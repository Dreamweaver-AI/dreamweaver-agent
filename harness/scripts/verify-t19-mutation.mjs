// Execute with isolated sources, builds and SDK exports; never edit production.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const out = join(root, ".artifacts", `t19-gate-mutation-${randomUUID()}`);
mkdirSync(out, { recursive: true });
const sourceFile = "harness/src/capacity/coordinator.ts", testFile = "harness/test/t19-lifecycle.test.ts";
const targets = [
  ['if (this.store.query("SELECT enabled FROM node_claim_gates WHERE incarnation=?", [params.incarnation])[0]?.enabled !== 1) throw harnessError("NODE_STATE_INVALID", "Node has stopped claiming work");', 'if (false) throw harnessError("NODE_STATE_INVALID", "Node has stopped claiming work");'],
  ['write("UPDATE node_claim_gates SET enabled=? WHERE incarnation=? AND enabled=?", [1, params.incarnation, 1])', 'write("UPDATE node_claim_gates SET enabled=enabled+0 WHERE incarnation=?", [params.incarnation])'],
];
const hash = file => createHash("sha256").update(readFileSync(join(root, file))).digest("hex");
const before = hash(sourceFile);
function workspace(name) {
  const path = join(out, name); mkdirSync(path, { recursive: true });
  for (const file of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", "core/src", "core/package.json", "harness/test/fixtures", testFile]) {
    mkdirSync(dirname(join(path, file)), { recursive: true }); cpSync(join(root, file), join(path, file), { recursive: true });
  }
  return path;
}
function run(path, args, log) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(out, log), text); assert(!result.error, String(result.error)); return { code: result.status, text };
}
function build(path, name) {
  const result = run(path, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build.txt`);
  assert.equal(result.code, 0, result.text); cpSync(join(path, "core/package.json"), join(path, "dist/core/package.json"));
}
const baseline = workspace("baseline"); build(baseline, "baseline");
const args = ["--import", "tsx", "--test", "--test-name-pattern=delayed claim", testFile];
const green = run(baseline, args, "baseline-test.txt"); assert.equal(green.code, 0, green.text);
const mutant = workspace("mutant"), target = join(mutant, sourceFile);
let contents = readFileSync(target, "utf8");
for (const [from, to] of targets) { assert.equal(contents.split(from).length, 2); contents = contents.replace(from, to); }
writeFileSync(target, contents); build(mutant, "mutant");
const red = run(mutant, args, "mutant-test.txt");
assert.notEqual(red.code, 0); assert.match(red.text, /AssertionError/); assert.doesNotMatch(red.text, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
assert.equal(hash(sourceFile), before);
writeFileSync(join(out, "summary.json"), JSON.stringify({ productionHash: before, targets, baselineExit: green.code, mutantExit: red.code, baselineSDK: join(baseline, "dist/harness/src/index.js"), mutantSDK: join(mutant, "dist/harness/src/index.js") }, null, 2));
process.stdout.write(`Gate baseline passed and isolated mutant failed as expected: ${out}\n`);
