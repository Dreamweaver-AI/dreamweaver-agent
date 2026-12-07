// Build and test isolated copies; the package self-reference must resolve to each copy's dist.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = join(root, ".artifacts", `t20-frame-mutation-${randomUUID()}`);
const file = "harness/src/execution/run.ts", test = "harness/test/t20-report-transport-limit.test.ts";
const original = 'if (Buffer.byteLength(canonicalJson(input), "utf8") > options.maxFrameBytes) { block(work, view, "LIMIT_EXCEEDED", "Frame exceeds size limit", { waitID: view.wait.id }); return; }';
const sourceHash = createHash("sha256").update(readFileSync(join(root, file))).digest("hex");
mkdirSync(output, { recursive: true });
function command(path, args, name) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", timeout: 60000, windowsHide: true });
  const log = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(output, name), log);
  assert(!result.error, String(result.error));
  return { status: result.status, log };
}
for (const name of ["baseline", "mutant"]) {
  const workspace = join(output, name);
  for (const path of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", "harness/test/fixtures", test, "core/src", "core/package.json"]) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true }); cpSync(join(root, path), join(workspace, path), { recursive: true });
  }
  if (name === "mutant") {
    const target = join(workspace, file), source = readFileSync(target, "utf8");
    assert.equal(source.split(original).length, 2);
    writeFileSync(target, source.replace(original, original.replace("> options.maxFrameBytes)", "> options.maxFrameBytes && options.maxFrameBytes < 0)")));
  }
  const build = command(workspace, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build.txt`);
  assert.equal(build.status, 0, build.log);
  cpSync(join(workspace, "core/package.json"), join(workspace, "dist/core/package.json"));
  const resolved = command(workspace, ["--input-type=module", "-e", 'console.log(import.meta.resolve("@dreamweaver_ai/agent/harness"))'], `${name}-sdk.txt`);
  assert.equal(resolved.status, 0, resolved.log);
  assert(resolved.log.includes(`/` + name + `/dist/harness/src/index.js`), resolved.log);
  const result = command(workspace, ["--import", "tsx", "--test", "--test-name-pattern=oversized wake frame", test], `${name}-test.txt`);
  if (name === "baseline") assert.equal(result.status, 0, result.log);
  else {
    assert.notEqual(result.status, 0, result.log);
    assert.match(result.log, /AssertionError/);
    assert.doesNotMatch(result.log, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
  }
}
assert.equal(createHash("sha256").update(readFileSync(join(root, file))).digest("hex"), sourceHash);
process.stdout.write(`${output}\n`);
