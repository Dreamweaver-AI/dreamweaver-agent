// Run from package/. Every mutant has its own source, build and SDK export map.
// No production file is edited; retain workspaces and logs for inspection.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = join(root, ".artifacts", `t16-close-mutations-${randomUUID()}`);
mkdirSync(output, { recursive: true });
const runFile = "harness/src/execution/run.ts", nodeFile = "harness/src/capacity/node.ts";
const control = "harness/test/t16-control-storage-unknown.test.ts", effect = "harness/test/t16-effect-process.test.ts", engine = "harness/test/t16-engine-competition.test.ts";
const before = "canonicalJson(work) !== (proof ? sealed.work : sealed.beforeWork)";
const call = 'const returned = phase === "execute" ? await definition.execute(copyJson(assignment.request.input), context) : await definition.reconcile!(copyJson(assignment.request.input), context);';
const cases = [
  { name: "ignore-control-before-state", file: runFile, from: before, to: "false", test: control, pattern: "cancel.control_arm before-state-mismatch COMMIT in initial" },
  { name: "absence-means-retry", file: nodeFile, from: call, to: call.replace("const returned", "let returned") + '\n        if (phase === "reconcile" && "payload" in returned && returned.payload.kind === "unresolved") returned = { payload: { kind: "retryable" }, evidence: { unsafe: "absence implies safe" }, measurements: [] };', test: effect, pattern: "independent absent-query evidence" },
  { name: "abort-means-retry", file: nodeFile, from: call, to: call.replace("await definition.execute(copyJson(assignment.request.input), context)", 'await definition.execute(copyJson(assignment.request.input), context).catch(error => { if (error?.name === "AbortError") return definition.execute(copyJson(assignment.request.input), context); throw error; })'), test: engine, pattern: "AbortError after an external effect" },
];
const hash = path => createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
const hashes = Object.fromEntries([runFile, nodeFile].map(path => [path, hash(path)]));
function workspace(name) {
  const path = join(output, name); mkdirSync(path, { recursive: true });
  for (const file of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", "core/src", "core/package.json", "harness/test/fixtures", control, effect, engine]) {
    mkdirSync(dirname(join(path, file)), { recursive: true }); cpSync(join(root, file), join(path, file), { recursive: true });
  }
  return path;
}
function command(path, args, log) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(output, log), text); assert(!result.error, String(result.error)); return { code: result.status, text };
}
function build(path, name) {
  const result = command(path, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build.txt`);
  assert.equal(result.code, 0, result.text); cpSync(join(path, "core/package.json"), join(path, "dist/core/package.json"));
}
const summary = [];
const baseline = workspace("baseline"); build(baseline, "baseline");
for (const entry of cases) {
  const args = ["--import", "tsx", "--test", `--test-name-pattern=${entry.pattern}`, entry.test];
  const green = command(baseline, args, `${entry.name}-baseline.txt`); assert.equal(green.code, 0, green.text);
  const path = workspace(entry.name), sourcePath = join(path, entry.file), source = readFileSync(sourcePath, "utf8");
  assert.equal(source.split(entry.from).length, 2, "mutation target must be unique");
  writeFileSync(sourcePath, source.replace(entry.from, entry.to));
  writeFileSync(join(output, `${entry.name}-change.json`), JSON.stringify({ file: entry.file, from: entry.from, to: entry.to }, null, 2));
  build(path, entry.name);
  const red = command(path, args, `${entry.name}-mutant.txt`);
  assert.notEqual(red.code, 0, `mutant survived: ${entry.name}`);
  assert.match(red.text, /AssertionError/, red.text);
  assert.doesNotMatch(red.text, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
  summary.push({ name: entry.name, baselineExit: green.code, mutantExit: red.code });
  process.stdout.write(`${entry.name}: baseline passed, mutant killed\n`);
}
for (const [path, expected] of Object.entries(hashes)) assert.equal(hash(path), expected, "production source changed");
writeFileSync(join(output, "summary.json"), JSON.stringify({ hashes, results: summary }, null, 2));
process.stdout.write(`${output}\n`);
