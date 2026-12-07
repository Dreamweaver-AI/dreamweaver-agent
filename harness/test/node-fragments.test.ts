import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { HarnessError } from "../src/contract/index.js";
import { NodeFragmentReceiver, NodeFragmentSender, type NodeFragmentLimits } from "../src/message/node-fragments.js";

const owner = { domainID: "domain", principalID: "worker" };
const options = (extra: Partial<NodeFragmentLimits> = {}): NodeFragmentLimits => ({ maxFrameBytes: 4, maxTransferBytes: 64, maxActiveTransfers: 3, maxReservedBytes: 128, ttlMs: 100, ...extra });
const code = (expected: string) => (error: unknown) => error instanceof HarnessError && error.info.code === expected;

test("node fragments reconstruct exact UTF-8 bytes and accept only identical contiguous replays", () => {
  const body = Buffer.from('{"method":"report","value":"你好🙂"}', "utf8");
  const sender = new NodeFragmentSender(body, 4, "stable-id"), receiver = new NodeFragmentReceiver(options());
  body.fill(0); // Sender fixed its content before a caller could mutate it.
  let offset = 0, full: Buffer | undefined;
  while (offset < sender.total) {
    const part = sender.fragment(offset), first = receiver.accept(owner, part.meta, part.bytes);
    const replay = receiver.accept(owner, part.meta, part.bytes);
    assert.equal(replay.complete, first.complete);
    if (first.complete) { full = first.bytes; assert(replay.complete && replay.bytes.equals(full)); break; }
    offset = first.nextOffset;
  }
  assert.equal(full?.toString("utf8"), '{"method":"report","value":"你好🙂"}');
  const first = sender.fragment(0), changed = Buffer.from(first.bytes); changed[0] = changed[0]! ^ 1;
  assert.throws(() => receiver.accept(owner, first.meta, changed), code("REQUEST_CONFLICT"));
  assert.throws(() => receiver.accept(owner, { ...first.meta, total: first.meta.total + 1 }, first.bytes), code("REQUEST_CONFLICT"));
  receiver.release(owner, sender.transferID); receiver.close();
});

test("node fragments reject gaps, conflicting digests, cross-principal reuse and incomplete dispatch", () => {
  const sender = new NodeFragmentSender(Buffer.from("abcdefgh"), 4, "stable-id"), receiver = new NodeFragmentReceiver(options());
  const first = sender.fragment(0), next = sender.fragment(4);
  assert.throws(() => receiver.accept(owner, next.meta, next.bytes), code("INVALID_ARGUMENT"));
  assert.deepEqual(receiver.accept(owner, first.meta, first.bytes), { complete: false, nextOffset: 4 });
  assert.throws(() => receiver.accept({ ...owner, principalID: "another" }, next.meta, next.bytes), code("INVALID_ARGUMENT"));
  assert.throws(() => receiver.accept(owner, { ...next.meta, digest: "0".repeat(64) }, next.bytes), code("REQUEST_CONFLICT"));
  const result = receiver.accept(owner, next.meta, next.bytes); assert(result.complete); assert.equal(result.bytes.toString(), "abcdefgh");
  receiver.close();
});

test("node fragments reject corrupt completed content and enforce both frame and staging quotas", () => {
  const receiver = new NodeFragmentReceiver(options({ maxActiveTransfers: 1, maxReservedBytes: 16 }));
  const first = { transferID: "one", total: 8, offset: 0, digest: createHash("sha256").update("abcdefgh").digest("hex") };
  assert.deepEqual(receiver.accept(owner, first, Buffer.from("abcd")), { complete: false, nextOffset: 4 });
  assert.throws(() => receiver.accept(owner, { ...first, transferID: "two" }, Buffer.from("abcd")), code("LIMIT_EXCEEDED"));
  assert.throws(() => receiver.accept(owner, { ...first, offset: 4 }, Buffer.from("efghi")), code("LIMIT_EXCEEDED"));
  assert.throws(() => receiver.accept(owner, { ...first, offset: 4 }, Buffer.from("efgX")), code("INVALID_ARGUMENT"));
  assert.throws(() => receiver.accept(owner, { ...first, transferID: "two" }, Buffer.from("abcd")), code("LIMIT_EXCEEDED"));
  receiver.release(owner, "one"); // Explicit cleanup frees the failed staging reservation.
  assert.deepEqual(receiver.accept(owner, { ...first, transferID: "two" }, Buffer.from("abcd")), { complete: false, nextOffset: 4 });
  receiver.close();
});

test("node fragment metadata cannot grow without a separate fragment-count bound", () => {
  const receiver = new NodeFragmentReceiver(options({ maxFragments: 2 }));
  const sender = new NodeFragmentSender(Buffer.from("abcdefghijkl"), 4, "stable-id");
  const first = sender.fragment(0);
  assert.throws(() => receiver.accept(owner, first.meta, first.bytes), code("LIMIT_EXCEEDED"));
  const smaller = new NodeFragmentSender(Buffer.from("abcdefgh"), 4, "smaller"), part = smaller.fragment(0);
  assert.throws(() => receiver.accept(owner, part.meta, part.bytes.subarray(0, 1)), code("INVALID_ARGUMENT"));
  receiver.close();
});

test("node fragment staging expires, is owner-scoped and does not survive coordinator restart", () => {
  let now = 1000;
  const receiver = new NodeFragmentReceiver(options({ maxActiveTransfers: 1, clock: () => now }));
  const sender = new NodeFragmentSender(Buffer.from("abcdefgh"), 4, "stable-id"), first = sender.fragment(0);
  receiver.accept(owner, first.meta, first.bytes);
  receiver.release({ ...owner, principalID: "other" }, sender.transferID);
  assert.throws(() => receiver.accept(owner, { ...first.meta, transferID: "other" }, first.bytes), code("LIMIT_EXCEEDED"));
  now += 100;
  assert.deepEqual(receiver.accept(owner, { ...first.meta, transferID: "other" }, first.bytes), { complete: false, nextOffset: 4 });
  receiver.close(); assert.throws(() => receiver.accept(owner, first.meta, first.bytes), code("NODE_STATE_INVALID"));
  const restarted = new NodeFragmentReceiver(options({ clock: () => now }));
  const next = sender.fragment(4);
  assert.throws(() => restarted.accept(owner, next.meta, next.bytes), code("INVALID_ARGUMENT"));
  restarted.close();
});
