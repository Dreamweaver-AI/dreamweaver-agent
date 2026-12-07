import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DiskNodeFragments } from "../src/message/disk-node-fragments.js";
import { HarnessError } from "../src/contract/index.js";

const owner = { domainID: "domain", principalID: "worker" };
const code = (expected: string) => (error: unknown) => error instanceof HarnessError && error.info.code === expected;

test("disk fragments accept over 128 MiB with exact replay, isolation and bounded reservation", async () => {
  const parent = await mkdtemp(join(tmpdir(), "harness-disk-fragments-test-"));
  const frame = Buffer.alloc(1_048_576, 97), last = Buffer.from("last");
  const hash = createHash("sha256"); for (let i = 0; i < 129; i++) hash.update(frame); hash.update(last);
  const meta = { transferID: "stable-id", total: 129 * frame.length + last.length, offset: 0, digest: hash.digest("hex") };
  const receiver = await DiskNodeFragments.create(parent, meta.total);
  try {
    assert.deepEqual(await receiver.accept(owner, meta, frame), { complete: false, nextOffset: frame.length });
    assert.deepEqual(await receiver.accept(owner, meta, frame), { complete: false, nextOffset: frame.length });
    const altered = Buffer.from(frame); altered[0] = 98;
    await assert.rejects(receiver.accept(owner, meta, altered), code("REQUEST_CONFLICT"));
    await assert.rejects(receiver.accept({ ...owner, principalID: "other" }, { ...meta, offset: frame.length }, frame), code("INVALID_ARGUMENT"));
    await assert.rejects(receiver.accept(owner, { ...meta, transferID: "other" }, frame), code("LIMIT_EXCEEDED"));
    let yielded = false; setImmediate(() => { yielded = true; });
    for (let i = 1; i < 129; i++) {
      const result = await receiver.accept(owner, { ...meta, offset: i * frame.length }, frame);
      assert(!result.complete);
    }
    assert(yielded, "asynchronous disk writes must yield to the event loop");
    const result = await receiver.accept(owner, { ...meta, offset: 129 * frame.length }, last);
    assert(result.complete); assert.equal(result.bytes.length, meta.total);
    assert.equal(createHash("sha256").update(result.bytes).digest("hex"), meta.digest);
  } finally { await receiver.close(); assert.deepEqual(await readdir(parent), [".harness-fragments-index.sqlite"]); await rm(parent, { recursive: true, force: true }); }
});

test("disk staging rejects corrupted final digest and restarts without accepting a later offset", async () => {
  const parent = await mkdtemp(join(tmpdir(), "harness-disk-fragments-test-"));
  const first = Buffer.alloc(1_048_576, 97), last = Buffer.from("z");
  const meta = { transferID: "same", total: first.length + 1, offset: 0, digest: "0".repeat(64) };
  let receiver = await DiskNodeFragments.create(parent, meta.total);
  try {
    await receiver.accept(owner, meta, first);
    await assert.rejects(receiver.accept(owner, { ...meta, offset: first.length }, last), code("INVALID_ARGUMENT"));
    await receiver.close(); receiver = await DiskNodeFragments.create(parent, meta.total);
    await assert.rejects(receiver.accept(owner, { ...meta, offset: first.length }, last), code("INVALID_ARGUMENT"));
  } finally { await receiver.close(); await rm(parent, { recursive: true, force: true }); }
});

test("disk staging checks bytes actually read after a staged file is modified", async () => {
  const parent = await mkdtemp(join(tmpdir(), "harness-disk-fragments-test-"));
  const receiver = await DiskNodeFragments.create(parent, 1_048_577);
  const first = Buffer.alloc(1_048_576, 97), last = Buffer.from("z");
  const meta = { transferID: "tamper", total: first.length + 1, offset: 0, digest: createHash("sha256").update(first).update(last).digest("hex") };
  try {
    await receiver.accept(owner, meta, first);
    const names = (await readdir(receiver.directory)).filter(name => !name.startsWith(".lease.sqlite")); assert.equal(names.length, 1);
    const file = await open(join(receiver.directory, names[0]!), "r+");
    try { await file.write(Buffer.from("b"), 0, 1, 0); } finally { await file.close(); }
    await assert.rejects(receiver.accept(owner, { ...meta, offset: first.length }, last), code("INVALID_ARGUMENT"));
  } finally { await receiver.close(); await rm(parent, { recursive: true, force: true }); }
});
