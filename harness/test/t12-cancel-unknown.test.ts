import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const when of ["before", "after"] as const) test(`T12 cancellation Core completion unknown ${when} commit preserves the original operation`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand"); f.auth.replace(credentials);
  let release!: () => void, driverCalls = 0, operationID = "", injections = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind !== "core.complete" || !(batch.request as { controlCancellation?: unknown }).controlCancellation) return originalCommit.call(this, batch);
    injections++; operationID = batch.operationID;
    if (when === "after") originalCommit.call(this, batch);
    throw harnessError("INTERNAL_ERROR", "injected uncertain cancellation control", { operationID }, "uncertain");
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() { driverCalls++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" }; } });
  try {
    await node.start(); const submitted = await client.client.submit({ requestKey: `control-${when}`, agent: agentRef, input: null, config: null });
    await eventually(() => driverCalls === 1, "Driver held before cancellation");
    const accepted = await client.client.requestCancel({ requestKey: `cancel-control-${when}`, runID: submitted.runID, reason: "stop" });
    assert.equal(accepted.cancelRequested, true);
    await eventually(() => injections === 1, "original Core cancellation operation uncertain");
    assert(operationID);
    assert.equal((await client.client.getCommand({ requestKey: `cancel-control-${when}` }))?.status, "applied");
    assert.equal(f.observer.query("SELECT * FROM cancellation_barriers WHERE run_id=?", [submitted.runID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM work_items WHERE kind=? AND subject_id=?", ["cancel_cleanup", submitted.runID]).length, 1);
    const proof = f.observer.getCommit(operationID);
    assert.equal(Boolean(proof), when === "after");
    const completions = f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", submitted.runID]);
    assert.equal(completions.length, when === "after" ? 1 : 0);
    if (proof) { assert.equal(proof.operationID, operationID); assert.equal(proof.subjectID, submitted.runID); }
    release(); await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(driverCalls, 1); assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [submitted.runID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [submitted.runID]).length, 0);
    if (when === "before") { const run = await client.client.getRun({ runID: submitted.runID }); assert.equal(run.outcome, null); assert.equal(run.cancelRequested, true); }
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", submitted.runID]).length, when === "after" ? 1 : 0);
  } finally { release(); }
});

for (const when of ["before", "after"] as const) test(`T12 unstarted cancellation Core.start unknown ${when} commit keeps control identity through service restart`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const { DatabaseSync } = await import("node:sqlite");
  const db = f.track(new DatabaseSync(f.databasePath));
  db.exec("CREATE TRIGGER t12_unknown_start_barrier BEFORE INSERT ON frames BEGIN SELECT RAISE(ABORT,'hold business start'); END");
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let driverCalls = 0, operationID = "", injections = 0;
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { driverCalls++; throw new Error("unstarted control must not call Driver"); } });
  await node.start(); const submitted = await client.client.submit({ requestKey: `unstarted-${when}`, agent: agentRef, input: null, config: null });
  await node.stop({ mode: "interrupt", timeoutMs: 500 }); db.exec("DROP TRIGGER t12_unknown_start_barrier");
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [submitted.runID]).length, 0);
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind !== "core.start" || !(batch.request as { controlCancellation?: unknown }).controlCancellation) return originalCommit.call(this, batch);
    injections++; operationID = batch.operationID;
    if (when === "after") originalCommit.call(this, batch);
    throw harnessError("INTERNAL_ERROR", "injected uncertain control start", { operationID }, "uncertain");
  });
  await client.client.requestCancel({ requestKey: `cancel-unstarted-${when}`, runID: submitted.runID, reason: null });
  await eventually(() => injections === 1, "original control start became uncertain");
  const proof = f.observer.getCommit(operationID); assert.equal(Boolean(proof), when === "after");
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [submitted.runID]).length, 0); assert.equal(driverCalls, 0);
  assert.equal(f.observer.query("SELECT * FROM work_items WHERE kind=? AND subject_id=?", ["cancel_cleanup", submitted.runID]).length, 1);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", submitted.runID]).length, 0);
  // This is a service close/start in one process, not process termination or a cold active-Core recovery claim.
  t.mock.restoreAll(); await f.restart();
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "control cancellation completes after recovery");
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [submitted.runID]).length, 0); assert.equal(driverCalls, 0);
  assert.equal(f.observer.query("SELECT * FROM work_items WHERE kind=? AND subject_id=?", ["cancel_cleanup", submitted.runID]).length, 1);
  const original = f.observer.getCommit(operationID);
  assert.equal(Boolean(original), when === "after");
  const starts = f.observer.query("SELECT operation_id FROM history WHERE type=? AND subject_id=?", ["core.start", submitted.runID]);
  assert.equal(starts.length, 1);
  if (when === "after") assert.equal(starts[0]!.operation_id, operationID);
  else {
    assert.notEqual(starts[0]!.operation_id, operationID);
    const recovery = f.observer.query("SELECT request_json FROM history WHERE type='cancel.control_recovered_uncommitted' AND subject_id=?", [submitted.runID]);
    assert.equal(recovery.length, 1);
    assert.equal(JSON.parse(recovery[0]!.request_json as string).originalOperationID, operationID);
  }
  const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]!;
  const view = JSON.parse(row.snapshot_json as string);
  assert.deepEqual(view.outcome, { kind: "cancelled", reason: null });
  assert.equal(view.frameCount, 0);
});
