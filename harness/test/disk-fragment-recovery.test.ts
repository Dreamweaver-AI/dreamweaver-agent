import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DiskNodeFragments } from "../src/message/disk-node-fragments.js";

test("disk staging shares quota across live owners and reclaims only a dead owner's files", { timeout: 10000 }, async t => {
  const parent = mkdtempSync(join(tmpdir(), "harness-disk-recovery-"));
  const unrelated = join(parent, ".harness-fragments-user"); mkdirSync(unrelated); writeFileSync(join(unrelated, "keep"), "user data");
  const child = fork(fileURLToPath(new URL("./fixtures/disk-fragment-owner.ts", import.meta.url)), [parent],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const owners: DiskNodeFragments[] = [];
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const ended = once(child, "exit"); child.kill("SIGKILL"); await ended; }
    for (const owner of owners) await owner.close();
    rmSync(parent, { recursive: true, force: true });
  });
  const [message] = await once(child, "message") as [{ directory: string }];
  const receiver = await DiskNodeFragments.create(parent, 1_048_577); owners.push(receiver);
  assert(existsSync(message.directory), "a live owner's directory must be retained");
  const bytes = Buffer.alloc(1_048_576, 97), meta = { transferID: "next", offset: 0, total: bytes.length + 1, digest: "0".repeat(64) };
  await assert.rejects(receiver.accept({ domainID: "domain", principalID: "worker" }, meta, bytes),
    (error: unknown) => (error as { info?: { code?: string } }).info?.code === "LIMIT_EXCEEDED");
  const ended = once(child, "exit"); child.kill("SIGKILL"); await ended;
  const next = await DiskNodeFragments.create(parent, 1_048_577); owners.push(next);
  assert(!existsSync(message.directory), "OS lock release must permit orphan collection after process death");
  assert(existsSync(receiver.directory), "another live owner must survive collection");
  assert.equal(readFileSync(join(unrelated, "keep"), "utf8"), "user data");
  assert.deepEqual(await receiver.accept({ domainID: "domain", principalID: "worker" }, meta, bytes),
    { complete: false, nextOffset: bytes.length });
});
