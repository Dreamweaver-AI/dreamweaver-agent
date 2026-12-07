// Independent builds prove that the HTTP envelope guard prevents these writes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = join(root, ".artifacts", `t20-envelope-mutation-${randomUUID()}`);
mkdirSync(output, { recursive: true });
function command(path, args, log) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(output, log), text); assert(!result.error, String(result.error));
  return { code: result.status, text };
}
function workspace(name, mutant) {
  const path = join(output, name); mkdirSync(path, { recursive: true });
  for (const file of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", "core/src", "core/package.json", "harness/test/fixtures", "harness/test/t20-http-envelope-repro.test.ts"]) {
    mkdirSync(dirname(join(path, file)), { recursive: true }); cpSync(join(root, file), join(path, file), { recursive: true });
  }
  if (mutant) {
    const file = join(path, "harness/src/message/server.ts"), source = readFileSync(file, "utf8");
    const target = "assertEnvelopeCapacity(requestID!, binding, info.maxResponseBytes);";
    assert.equal(source.split(target).length, 3);
    writeFileSync(file, source.replaceAll(target, "void 0;"));
    // Also disable the narrower use-case guards, so the test exposes the
    // original transport vulnerability through both real mutations.
    for (const [relative, before, after] of [
      ["harness/src/execution/submit.ts", "if (request.agent.version !== undefined) {", "if (false && request.agent.version !== undefined) {"],
      ["harness/src/execution/cancel.ts", "> options.maxResponseBytes) {", "> Number.MAX_SAFE_INTEGER) {"],
    ]) {
      const targetFile = join(path, relative), original = readFileSync(targetFile, "utf8");
      assert.equal(original.split(before).length, 2);
      writeFileSync(targetFile, original.replace(before, after));
    }
  }
  const build = command(path, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build.txt`);
  assert.equal(build.code, 0, build.text); cpSync(join(path, "core/package.json"), join(path, "dist/core/package.json"));
  return path;
}
const args = ["--import", "tsx", "--test", "--test-name-pattern=oversized authenticated principal", "harness/test/t20-http-envelope-repro.test.ts"];
const green = command(workspace("baseline", false), args, "baseline.txt"); assert.equal(green.code, 0, green.text);
const red = command(workspace("mutant", true), args, "mutant.txt");
assert.notEqual(red.code, 0); assert.match(red.text, /AssertionError/);
assert.match(red.text, /T20_HTTP_PRINCIPAL_OBSERVED/); assert.match(red.text, /"status":"applied"/);
assert.doesNotMatch(red.text, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
writeFileSync(join(output, "summary.json"), JSON.stringify({ baselineExit: green.code, mutantExit: red.code, mutation: "disable envelope preflight calls and the submit/cancel response guards" }, null, 2));
process.stdout.write(`Envelope preflight: baseline passed, isolated mutant detected\n${output}\n`);
