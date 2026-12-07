import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJsonChunks, harnessError } from "../src/contract/index.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { CanonicalNodeFragmentSender } from "../src/message/canonical-node-fragment-sender.js";
import { DiskNodeFragments } from "../src/message/disk-node-fragments.js";
import { connect, setNodeFragmentThresholdForTest } from "../src/message/client.js";
import { createHarnessNode } from "../src/capacity/index.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

test("canonical v2 node request keeps separate native values without a whole encoded request", async t => {
  const parent = await mkdtemp(join(tmpdir(), "harness-canonical-node-")), receiver = await DiskNodeFragments.create(parent, 100_000);
  t.after(async () => { await receiver.close(); await rm(parent, { recursive: true, force: true }); });
  const value = { assignment: { input: "a".repeat(20000) }, conclusion: { state: "b".repeat(20000) } };
  const restore = setWholeJsonLimitForTest(32768); t.after(restore);
  const sender = await CanonicalNodeFragmentSender.create(value, 100_000), frame = sender.fragment(0);
  assert.deepEqual(sender.fragment(0), frame);
  let checks = 0;
  await assert.rejects(receiver.accept({ domainID: "domain", principalID: "worker" }, frame.meta, frame.bytes, true, () => {
    if (++checks === 3) throw harnessError("FORBIDDEN", "Revoked during canonical request read");
  }), (error: any) => error.info?.code === "FORBIDDEN");
  const result = await receiver.accept({ domainID: "domain", principalID: "worker" }, frame.meta, frame.bytes, true, () => {});
  assert.ok(result.complete); assert.deepEqual(result.value, value);
  const hash = createHash("sha256"); for (const part of canonicalJsonChunks(value)) hash.update(part);
  assert.equal(sender.digest, hash.digest("hex"));
});

test("canonical v2 node request rejects noncanonical bytes after incremental decoding", async t => {
  const parent = await mkdtemp(join(tmpdir(), "harness-canonical-node-")), receiver = await DiskNodeFragments.create(parent, 1000);
  t.after(async () => { await receiver.close(); await rm(parent, { recursive: true, force: true }); });
  const bytes = Buffer.from('{"z":1,"a":2}');
  await assert.rejects(receiver.accept({ domainID: "domain", principalID: "worker" }, { transferID: "noncanonical", offset: 0, total: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") }, bytes, true, () => {}),
    (error: any) => error.info?.code === "INVALID_ARGUMENT");
});

test("real node carries Driver input, continuation and checkpoint through canonical v2 requests", { timeout: 10000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 }), restore = setNodeFragmentThresholdForTest(8192); t.after(restore);
  const worker = f.track(await connect({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }, createHarnessNode));
  const client = f.track(await connect({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }, createHarnessNode));
  const input = { input: "i".repeat(20000) }, state = { state: "s".repeat(20000) }, checkpoint = { saved: "c".repeat(20000) }; let calls = 0, frames = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) { calls++; assert.deepEqual((await context.saveCheckpoint(checkpoint)).value, checkpoint); return { payload: { kind: "succeeded", value: true }, evidence: { done: true }, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(frame) {
    frames++; assert.deepEqual(frame.run.input, input);
    if (frame.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
    assert.deepEqual(frame.continuation?.state, state); return { kind: "complete", outcome: { kind: "succeeded", value: true }, remainingActions: "cancel" };
  } });
  await node.start(); const receipt = await client.client.submit({ requestKey: "canonical-node", agent: agentRef, input, config: null });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "canonical Driver/checkpoint run completes");
  assert.equal((await client.client.getRun({ runID: receipt.runID })).outcome?.kind, "succeeded"); assert.equal(calls, 1); assert.equal(frames, 2);
});
