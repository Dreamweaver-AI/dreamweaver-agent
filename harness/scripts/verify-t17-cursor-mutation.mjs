// Run from package/. Both cases use isolated source and their own built SDK.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = join(root, ".artifacts", `t17-cursor-mutation-${randomUUID()}`);
mkdirSync(output, { recursive: true });
const source = "harness/src/execution/queries.ts", test = "harness/test/t17-pagination.test.ts";
const before = "!timingSafeEqual(signature, expected)", after = "false";
const originalHash = createHash("sha256").update(readFileSync(join(root, source))).digest("hex");
function execute(path, args, log) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(output, log), text);
  assert(!result.error, String(result.error));
  return { code: result.status, text };
}
function workspace(name, mutant) {
  const path = join(output, name); mkdirSync(path, { recursive: true });
  for (const file of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", "core/src", "core/package.json", "harness/test/fixtures", test]) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    cpSync(join(root, file), join(path, file), { recursive: true });
  }
  if (mutant) {
    const file = join(path, source), text = readFileSync(file, "utf8");
    assert.equal(text.split(before).length, 2);
    writeFileSync(file, text.replace(before, after));
  }
  const build = execute(path, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build.txt`);
  assert.equal(build.code, 0, build.text);
  cpSync(join(path, "core/package.json"), join(path, "dist/core/package.json"));
  return path;
}
const args = ["--import", "tsx", "--test", "--test-name-pattern=SDK pages fix membership", test];
const green = execute(workspace("baseline", false), args, "baseline.txt");
assert.equal(green.code, 0, green.text);
const red = execute(workspace("mutant", true), args, "mutant.txt");
assert.notEqual(red.code, 0, "authentication mutant survived");
assert.match(red.text, /AssertionError/, red.text);
assert.match(red.text, /Missing expected rejection/, red.text);
assert.doesNotMatch(red.text, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
assert.equal(createHash("sha256").update(readFileSync(join(root, source))).digest("hex"), originalHash);
writeFileSync(join(output, "summary.json"), JSON.stringify({ source, originalHash, before, after, baselineExit: green.code, mutantExit: red.code }, null, 2));
process.stdout.write(`Cursor authentication: baseline passed, mutant detected\n${output}\n`);
