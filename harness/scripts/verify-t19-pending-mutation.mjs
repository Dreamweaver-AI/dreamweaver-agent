// Build and execute the SDK separately in each isolated copy.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const out = join(root, ".artifacts", `t19-pending-mutation-${randomUUID()}`);
mkdirSync(out, { recursive: true });
const sourceFile = "harness/src/capacity/coordinator.ts", testFile = "harness/test/t19-pending-claim.test.ts";
const from = 'claimID && !claim ? [{ table: "claim_receipt", id: claimID }] : undefined';
const hash = createHash("sha256").update(readFileSync(join(root, sourceFile))).digest("hex");
function workspace(name) {
  const path = join(out, name); mkdirSync(path, { recursive: true });
  for (const file of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", "core/src", "core/package.json", "harness/test/fixtures", testFile]) {
    mkdirSync(dirname(join(path, file)), { recursive: true }); cpSync(join(root, file), join(path, file), { recursive: true });
  }
  return path;
}
function run(path, args, log) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`; writeFileSync(join(out, log), output);
  assert(!result.error, String(result.error)); return { code: result.status, output };
}
function build(path, name) {
  const result = run(path, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build.txt`);
  assert.equal(result.code, 0, result.output); cpSync(join(path, "core/package.json"), join(path, "dist/core/package.json"));
  const sdk = run(path, ["--input-type=module", "-e", "process.stdout.write(import.meta.resolve('@dreamweaver_ai/agent/harness'))"], `${name}-sdk.txt`);
  assert.equal(sdk.code, 0, sdk.output); assert(sdk.output.includes(`/${name}/dist/harness/src/index.js`), sdk.output);
}
const args = ["--import", "tsx", "--test", "--test-name-pattern=between receipt read", testFile];
const baseline = workspace("baseline"); build(baseline, "baseline");
const green = run(baseline, args, "baseline-test.txt"); assert.equal(green.code, 0, green.output);
const mutant = workspace("mutant"), target = join(mutant, sourceFile);
let contents = readFileSync(target, "utf8"); assert.equal(contents.split(from).length, 2);
writeFileSync(target, contents.replace(from, "undefined")); build(mutant, "mutant");
const red = run(mutant, args, "mutant-test.txt"); assert.notEqual(red.code, 0); assert.match(red.output, /AssertionError/);
assert.doesNotMatch(red.output, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
assert.equal(createHash("sha256").update(readFileSync(join(root, sourceFile))).digest("hex"), hash);
writeFileSync(join(out, "summary.json"), JSON.stringify({ productionHash: hash, removedGuard: from, baselineExit: green.code, mutantExit: red.code, baselineSDK: join(baseline, "dist/harness/src/index.js"), mutantSDK: join(mutant, "dist/harness/src/index.js") }, null, 2));
process.stdout.write(`Baseline passed and isolated receipt-guard mutant failed: ${out}\n`);
