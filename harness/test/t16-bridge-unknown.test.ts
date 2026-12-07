import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const kind of ["core.recovery_suspend", "core.recovery_resume"] as const) for (const boundary of ["before", "after"] as const) test(`T16 cold bridge ${kind} ${boundary} COMMIT resolves original identity`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let release!: () => void, entered = 0, replacementCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() { entered++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "old" }, remainingActions: "cancel" }; } });
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false, operationID = "", oldConnection: DatabaseSync | undefined;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (!injected && input.kind === kind) { armed = true; operationID = input.operationID; }
    try { return commit.call(this, input); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; oldConnection = this; if (boundary === "after") exec.call(this, sql); throw new Error(`injected ${boundary} ${kind}`); }
    return exec.call(this, sql);
  });
  try {
    await node.start(); const receipt = await client.client.submit({ requestKey: `bridge-${kind}-${boundary}`, agent: agentRef, input: null, config: null });
    await eventually(() => entered === 1, "original active Driver");
    const frame = f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [receipt.runID])[0]!;
    const beforeEpoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    await f.restart();
    await eventually(() => injected && f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === beforeEpoch + 2, "bridge unknown closes and reopens coordinator connection");
    assert.ok(operationID); assert.throws(() => oldConnection!.prepare("SELECT 1").get());
    const replacementSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const replacement = replacementSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    replacement.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { replacementCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: "recovered" }, remainingActions: "cancel" }; } });
    await replacement.start();
    const finished = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "bridge recovery completes original frame");
    assert.deepEqual(finished.outcome, { kind: "succeeded", value: "recovered" }); assert.equal(finished.frameCount, 1); assert.equal(replacementCalls, 1);
    assert.deepEqual(f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [receipt.runID])[0], frame);
    const original = f.observer.query("SELECT operation_id,type FROM history WHERE operation_id=?", [operationID]);
    assert.equal(original.length, kind === "core.recovery_suspend" || boundary === "after" ? 1 : 0);
    if (original.length) assert.equal(original[0]!.type, kind);
    t.diagnostic(`cold bridge unknown: ${JSON.stringify({ kind, boundary, runID: receipt.runID, frameID: frame.id, originalOperationID: operationID, coordinatorEpochBefore: beforeEpoch, coordinatorEpochAfter: beforeEpoch + 2 })}`);
  } finally { release(); }
});
