import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const when of ["before", "after"] as const) test(`T12 cancellation control intent unknown ${when} commit preserves target identity and safe recovery`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand"); f.auth.replace(credentials);
  const db = f.track(new DatabaseSync(f.databasePath));
  db.exec("CREATE TRIGGER t12_intent_start_barrier BEFORE INSERT ON frames BEGIN SELECT RAISE(ABORT,'hold business start'); END");
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let driverCalls = 0, intentID = "", proposalID = "", injections = 0, targetCalls = 0;
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { driverCalls++; throw new Error("control path must not invoke Driver"); } });
  await node.start(); const submitted = await client.client.submit({ requestKey: `intent-${when}`, agent: agentRef, input: null, config: null });
  await node.stop({ mode: "interrupt", timeoutMs: 500 }); db.exec("DROP TRIGGER t12_intent_start_barrier");
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [submitted.runID]).length, 0);
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    // Hold the safe no-intent retry until the test has inspected the original boundary.
    if (when === "before" && injections && input.kind === "cancel.control_unarm") throw harnessError("REVISION_CONFLICT", "test retry barrier");
    if (input.kind === "core.start" && (input.request as { controlCancellation?: boolean }).controlCancellation) targetCalls++;
    if (input.kind !== "cancel.control_intent") return originalCommit.call(this, input);
    injections++; intentID = input.operationID;
    proposalID = (input.request as { proposal: { operationID: string } }).proposal.operationID;
    if (when === "after") originalCommit.call(this, input);
    throw harnessError("INTERNAL_ERROR", "injected uncertain control intent", { operationID: intentID }, "uncertain");
  });
  const requestKey = `cancel-intent-${when}`;
  const accepted = await client.client.requestCancel({ requestKey, runID: submitted.runID, reason: null });
  assert.equal(accepted.cancelRequested, true);
  await eventually(() => injections === 1, "control intent result uncertain");
  assert(intentID); assert(proposalID); assert.equal(targetCalls, 0);
  assert.equal(f.observer.getCommit(proposalID), null);
  const receipt = f.observer.getCommit(intentID); assert.equal(Boolean(receipt), when === "after");
  const work = f.observer.query("SELECT stage,result_json FROM work_items WHERE kind=? AND subject_id=?", ["run", submitted.runID])[0]!;
  assert.equal(work.stage, "cancel_control");
  if (when === "after") {
    const persisted = JSON.parse(work.result_json as string);
    assert.equal(persisted.proposal.operationID, proposalID);
    assert.equal((receipt!.evidence as { operationID: string }).operationID, proposalID);
  } else assert.equal(work.result_json, null);
  assert.equal(f.observer.query("SELECT * FROM work_items WHERE kind=? AND subject_id=?", ["cancel_cleanup", submitted.runID]).length, 1);
  assert.equal((await client.client.getCommand({ requestKey }))?.status, "applied");
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [submitted.runID]).length, 0);
  // Reopen the same SQLite coordinator in this process; this is not a process-kill test.
  t.mock.restoreAll(); await f.restart();
  if (when === "before") {
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "recovery when the target was never invoked and no intent exists");
    assert.equal(f.observer.getCommit(proposalID), null);
  } else {
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "cold recovery verifies the original intent and completes cancellation");
    const preserved = f.observer.getCommit(intentID);
    assert.equal((preserved!.evidence as { operationID: string }).operationID, proposalID);
    assert.equal(f.observer.getCommit(proposalID), null);
    const recovery = f.observer.query("SELECT request_json FROM history WHERE type='cancel.control_recovered_uncommitted' AND subject_id=?", [submitted.runID]);
    assert.equal(recovery.length, 1); assert.equal(JSON.parse(recovery[0]!.request_json as string).originalOperationID, proposalID);
    const starts = f.observer.query("SELECT operation_id FROM history WHERE type=? AND subject_id=?", ["core.start", submitted.runID]);
    assert.equal(starts.length, 1); assert.notEqual(starts[0]!.operation_id, proposalID);
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]!;
    assert.deepEqual(JSON.parse(row.snapshot_json as string).outcome, { kind: "cancelled", reason: null });
  }
  assert.equal(driverCalls, 0); assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [submitted.runID]).length, 0);
});
