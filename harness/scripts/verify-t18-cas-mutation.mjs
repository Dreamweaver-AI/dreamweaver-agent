// Build and test isolated copies. Neither the live source nor its dist is modified.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = join(root, ".artifacts", `t18-cas-mutation-${randomUUID()}`);
const source = "harness/src/execution/adopt-version.ts", target = "pointer.revision !== request.expectedRevision ||";
const originalHash = createHash("sha256").update(readFileSync(join(root, source))).digest("hex");
mkdirSync(output, { recursive: true });
function run(path, args, label) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const outputText = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(output, `${label}.txt`), outputText);
  assert(!result.error, String(result.error)); return { status: result.status, text: outputText };
}
function copy(name, mutate) {
  const path = join(output, name); mkdirSync(path, { recursive: true });
  for (const entry of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", "core/src", "core/package.json", "harness/test/fixtures", "harness/test/t18-version.test.ts"]) {
    mkdirSync(dirname(join(path, entry)), { recursive: true }); cpSync(join(root, entry), join(path, entry), { recursive: true });
  }
  if (mutate) {
    const file = join(path, source), contents = readFileSync(file, "utf8");
    assert.equal(contents.split(target).length, 2); writeFileSync(file, contents.replace(target, "false ||"));
  }
  const build = run(path, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build`);
  assert.equal(build.status, 0, build.text); cpSync(join(path, "core/package.json"), join(path, "dist/core/package.json"));
  const resolved = run(path, ["--input-type=module", "-e", 'console.log(import.meta.resolve("@dreamweaver_ai/agent/harness"))'], `${name}-sdk-path`);
  assert.equal(resolved.status, 0, resolved.text);
  assert.equal(fileURLToPath(resolved.text.trim()), join(path, "dist/harness/src/index.js"));
  return path;
}
const baseline = copy("baseline", false), mutant = copy("mutant", true);
const args = ["--import", "tsx", "--test", "--test-name-pattern=T18 durable adoption", "harness/test/t18-version.test.ts"];
const green = run(baseline, args, "baseline-test"), red = run(mutant, args, "mutant-test");
assert.equal(green.status, 0, green.text); assert.notEqual(red.status, 0, red.text);
assert.match(red.text, /AssertionError/); assert.doesNotMatch(red.text, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
assert.equal(createHash("sha256").update(readFileSync(join(root, source))).digest("hex"), originalHash);
writeFileSync(join(output, "summary.json"), JSON.stringify({ source, target, replacement: "false ||", originalHash, baselineExit: green.status, mutantExit: red.status }, null, 2));
process.stdout.write(`${output}\n`);
