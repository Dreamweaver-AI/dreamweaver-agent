import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { canonicalJson, canonicalJsonChunks } from "../src/contract/index.js";
import { CanonicalFragmentSender } from "../src/message/canonical-fragment-sender.js";

test("canonical fragment sender keeps the original snapshot, digest, identity and replay bytes", async () => {
  const value = { text: "界😀\\".repeat(30_000), tail: [1, 2, 3] }, expected = Buffer.from(canonicalJson(value));
  const source = canonicalJsonChunks(value);
  value.text = "changed"; value.tail[0] = 999;
  const sender = await CanonicalFragmentSender.create(source, expected.byteLength, "transfer-id");
  assert.equal(sender.total, expected.length);
  assert.equal(sender.digest, createHash("sha256").update(expected).digest("hex"));
  assert.equal(sender.transferID, "transfer-id");
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < sender.total; offset += 65_536) {
    const first = sender.fragment(offset), replay = sender.fragment(offset);
    assert.deepEqual(first, replay); frames.push(first.bytes);
  }
  assert.deepEqual(Buffer.concat(frames), expected);
  assert.deepEqual(Buffer.from(sender.fragment(0).bytes), expected.subarray(0, 65_536));
  assert.throws(() => sender.fragment(65_536 * 2), /not contiguous/);
});

test("canonical fragment sender rejects quotas and malformed frame sequences", async () => {
  const source = canonicalJsonChunks({ value: "界".repeat(100) });
  await assert.rejects(CanonicalFragmentSender.create(source, 5), /byte budget/);
  await assert.rejects(CanonicalFragmentSender.create([new Uint8Array(65_537)], 100_000), /chunk/);
  const invalid = { *[Symbol.iterator]() { yield Uint8Array.of(1); yield Uint8Array.of(2); } };
  const sender = await CanonicalFragmentSender.create(invalid, 10);
  assert.throws(() => sender.fragment(0), /source changed/);
});
