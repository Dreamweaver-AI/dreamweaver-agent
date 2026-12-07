// Rebuild the actual pre-migration coordinator in an isolated copy.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const repo = resolve(root, ".."), copy = join(root, ".artifacts", `t20-v24-${randomUUID()}`), archive = join(copy, "old.tar");
mkdirSync(copy, { recursive: true });
const run = (command, args, cwd, extra = {}) => {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 90000, ...extra });
  process.stdout.write(result.stdout ?? ""); process.stderr.write(result.stderr ?? "");
  assert(!result.error, String(result.error)); assert.equal(result.status, 0, `${command} failed`);
};
const baseline = "7ce2a38";
run("git", ["archive", "--format=tar", `--output=${archive}`, baseline, "package/harness/src", "package/core/src", "package/tsconfig.json", "package/tsconfig.build.json", "package/core/package.json", "package/package.json"], repo);
run("tar", ["-xf", archive, "-C", copy], root);
const oldRoot = join(copy, "package");
run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], oldRoot);
cpSync(join(oldRoot, "core/package.json"), join(oldRoot, "dist/core/package.json"));
process.stdout.write(`v24 source commit ${baseline}; isolated coordinator ${oldRoot}\n`);
run(process.execPath, ["--import", "tsx", "--test", "harness/scripts/t20-v24-compat.test.ts"], root, { env: { ...process.env, T20_OLD_SDK_ROOT: oldRoot } });
