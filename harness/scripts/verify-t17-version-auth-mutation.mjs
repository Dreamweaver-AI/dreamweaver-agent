// Isolate source and SDK builds; the mutant removes only per-version history authorization.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = join(root, ".artifacts", `t17-version-auth-mutation-${randomUUID()}`);
const sourceFile = "harness/src/execution/queries.ts", testFile = "harness/test/t17-version-history-auth.test.ts";
const target = "authorizeDefinition(principal, subject.definitionKind, subject.id, pointer.ref!.version);";
const hash = () => createHash("sha256").update(readFileSync(join(root, sourceFile))).digest("hex");
const before = hash();
mkdirSync(output, { recursive: true });
function run(path, args, name) {
  const result = spawnSync(process.execPath, args, { cwd: path, encoding: "utf8", timeout: 60000, windowsHide: true });
  const log = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(join(output, name), log);
  assert(!result.error, String(result.error));
  return { code: result.status, log };
}
for (const name of ["baseline", "mutant"]) {
  const workspace = join(output, name);
  for (const path of ["package.json", "tsconfig.json", "tsconfig.build.json", "harness/src", testFile, "core/src", "core/package.json"]) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true }); cpSync(join(root, path), join(workspace, path), { recursive: true });
  }
  if (name === "mutant") {
    const path = join(workspace, sourceFile), source = readFileSync(path, "utf8");
    assert.equal(source.split(target).length, 2, "mutation target must be unique");
    writeFileSync(path, source.replace(target, "void pointer.ref!.version;"));
  }
  const built = run(workspace, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], `${name}-build.txt`);
  assert.equal(built.code, 0, built.log);
  cpSync(join(workspace, "core/package.json"), join(workspace, "dist/core/package.json"));
  const sdk = run(workspace, ["--input-type=module", "-e", 'console.log(import.meta.resolve("@dreamweaver_ai/agent/harness"))'], `${name}-sdk.txt`);
  assert.equal(sdk.code, 0, sdk.log);
  assert(sdk.log.includes(`/${name}/dist/harness/src/index.js`), sdk.log);
  const result = run(workspace, ["--import", "tsx", "--test", testFile], `${name}-test.txt`);
  if (name === "baseline") assert.equal(result.code, 0, result.log);
  else {
    assert.notEqual(result.code, 0, result.log);
    assert.match(result.log, /AssertionError/);
    assert.doesNotMatch(result.log, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/);
  }
}
assert.equal(hash(), before, "production source changed during mutation");
writeFileSync(join(output, "summary.json"), JSON.stringify({ productionSourceSHA256: before, mutation: target, baseline: "passed", mutant: "assertion failed" }, null, 2));
process.stdout.write(`${output}\n`);
