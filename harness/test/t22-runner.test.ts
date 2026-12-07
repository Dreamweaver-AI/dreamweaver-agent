import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
import { test } from "node:test";

test("T22 runner rejects unknown groups and preserves existing evidence", () => {
  const directory = resolve(".artifacts", `t22-runner-${randomUUID()}`);
  const run = (group: string) => spawnSync(process.execPath, ["harness/scripts/verify-t22.mjs", directory, group], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const invalid = run("proces");
  assert.equal(invalid.error, undefined); assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown T22 group/);
  assert.equal(existsSync(directory), false);
  mkdirSync(directory, { recursive: true });
  const evidence = join(directory, "environment.json"); writeFileSync(evidence, "original evidence");
  const existing = run("process");
  assert.equal(existing.error, undefined); assert.equal(existing.status, 1);
  assert.match(existing.stderr, /EEXIST/);
  assert.equal(readFileSync(evidence, "utf8"), "original evidence");
  assert.deepEqual(readdirSync(directory), ["environment.json"]);
});
