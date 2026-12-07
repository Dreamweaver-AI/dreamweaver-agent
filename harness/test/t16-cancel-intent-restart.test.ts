import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const boundary of ["intent", "complete-before", "complete-after", "missing-intent"] as const) test(`T16 cold cancellation resolves ${boundary} with the original evidence`, { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  let inject = true, startBlocked = 0, operationID = "", intercepted = false;
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind === "run.start_ready") { startBlocked++; throw harnessError("REVISION_CONFLICT", "hold business start"); }
    if (inject && !intercepted && (boundary === "intent" || boundary === "missing-intent") && batch.kind === "cancel.control_intent") {
      intercepted = true; operationID = (batch.request as { proposal: { operationID: string } }).proposal.operationID;
      commit.call(this, batch);
      throw harnessError("INTERNAL_ERROR", "injected intent acknowledgement loss", { operationID }, "uncertain");
    }
    if (inject && !intercepted && (boundary === "complete-before" || boundary === "complete-after") && batch.kind === "core.complete" && (batch.request as { controlCancellation?: boolean }).controlCancellation) {
      intercepted = true; operationID = batch.operationID;
      if (boundary === "complete-after") commit.call(this, batch);
      throw harnessError("INTERNAL_ERROR", "injected completion uncertainty", { operationID }, "uncertain");
    }
    return commit.call(this, batch);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let drivers = 0;
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    drivers++; return { kind: "complete", outcome: { kind: "succeeded", value: "unexpected" }, remainingActions: "cancel" };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: `intent-submit-${boundary}`, agent: agentRef, input: null, config: null });
  await eventually(() => startBlocked > 0, "business start held before cancellation");
  await client.client.requestCancel({ requestKey: `intent-cancel-${boundary}`, runID: receipt.runID, reason: "stop" });
  await eventually(() => intercepted, "injected cancellation boundary");
  const before = f.observer.query("SELECT core_json,snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!;
  assert.equal(f.observer.query("SELECT id FROM frames WHERE run_id=?", [receipt.runID]).length, 0);
  assert.equal(drivers, 0);
  if (boundary === "complete-after") assert.equal(JSON.parse(before.snapshot_json as string).outcome.kind, "cancelled");
  else assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind='run' AND subject_id=?", [receipt.runID])[0]!.stage, "cancel_control");
  inject = false;
  if (boundary === "missing-intent") {
    const query = SQLiteStore.prototype.query;
    t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
      if (sql.startsWith("SELECT data_json FROM history WHERE type='cancel.control_intent'")) return [];
      return query.call(this, sql, params);
    });
  }
  await f.restart();
  if (boundary === "missing-intent") {
    await new Promise<void>(resolve => setTimeout(resolve, 50));
    assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind='run' AND subject_id=?", [receipt.runID])[0]!.stage, "cancel_control");
    assert.equal(f.observer.query("SELECT id FROM history WHERE type='cancel.control_recovered_uncommitted' AND subject_id=?", [receipt.runID]).length, 0);
  } else {
    const completed = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "cancel completion after coordinator restart");
    assert.deepEqual(completed.outcome, { kind: "cancelled", reason: "stop" }); assert.equal(completed.frameCount, 0); assert.equal(drivers, 0);
    if (boundary !== "complete-after") {
      const recovery = f.observer.query("SELECT request_json FROM history WHERE type='cancel.control_recovered_uncommitted' AND subject_id=?", [receipt.runID]);
      assert.equal(recovery.length, 1); assert.equal(JSON.parse(recovery[0]!.request_json as string).originalOperationID, operationID);
      assert.equal(f.observer.query("SELECT id FROM history WHERE operation_id=?", [operationID]).length, 0);
    } else assert.equal(f.observer.query("SELECT id FROM history WHERE operation_id=?", [operationID]).length, 1);
  }
});
