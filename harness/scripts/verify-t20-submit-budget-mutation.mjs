// Build independent source and SDK copies before checking the first-caller budget.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = join(root, ".artifacts", `t20-submit-budget-mutation-${randomUUID()}`);
mkdirSync(output, { recursive: true });
function command(path, args, log) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(output, log), text); assert(!result.error, String(result.error)); return { code: result.status, text };
}
function workspace(name, mutant) {
  const path = join(output, name); mkdirSync(path, { recursive: true });
  for (const file of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", "core/src", "core/package.json", "harness/test/fixtures", "harness/test/t20-submit-budget-restart.test.ts"]) {
    mkdirSync(dirname(join(path, file)), { recursive: true }); cpSync(join(root, file), join(path, file), { recursive: true });
  }
  if (mutant) {
    const file = join(path, "harness/src/execution/submit.ts"), source = readFileSync(file, "utf8");
    const before = "> prep.response_budget)", after = "> Number.MAX_SAFE_INTEGER)";
    assert.equal(source.split(before).length, 2); writeFileSync(file, source.replace(before, after));
  }
  const build = command(path, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build.txt`);
  assert.equal(build.code, 0, build.text); cpSync(join(path, "core/package.json"), join(path, "dist/core/package.json"));
  return path;
}
const args = ["--import", "tsx", "--test", "--test-name-pattern=original submit response budget", "harness/test/t20-submit-budget-restart.test.ts"];
const green = command(workspace("baseline", false), args, "baseline.txt"); assert.equal(green.code, 0, green.text);
const red = command(workspace("mutant", true), args, "mutant.txt");
assert.notEqual(red.code, 0); assert.match(red.text, /AssertionError/);
assert.doesNotMatch(red.text, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
writeFileSync(join(output, "summary.json"), JSON.stringify({ baselineExit: green.code, mutantExit: red.code, mutation: "ignore persisted original response budget" }, null, 2));
process.stdout.write(`Submit response budget: baseline passed, isolated mutant detected\n${output}\n`);
