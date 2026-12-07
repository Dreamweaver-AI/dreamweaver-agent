import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { readCompletionRequest, readDriverValue, SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const [remote, fault] of [[false, "none"], [false, "commit-response-lost"], [true, "none"], [true, "commit-response-lost"], [true, "parent-response-lost"]] as const) test(`Run completion reference preserves output and recovery: ${remote ? "remote" : "root"} / ${fault}`, { timeout: 12000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 }, { enableBoundReportTransfer: true });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory"); f.auth.replace(credentials);
  const failed = new Map<string, string>(), commit = SQLiteStore.prototype.commit;
  let armed = false, injected = false;
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "COMMIT" && armed) { armed = false; injected = true; throw new Error("lost Core completion acknowledgement"); }
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (fault !== "none" && !injected && batch.kind === "core.complete"
        && (fault !== "parent-response-lost" || this.query("SELECT id FROM runs WHERE id=? AND parent_action_id IS NULL", [batch.subjectID])[0])) armed = true;
    // Guard actual storage encoding; valid native wire frames are independently bounded.
    const release = setWholeJsonLimitForTest(131_072);
    try { return commit.call(this, batch); } catch (error) { failed.set(batch.kind, String(error)); throw error; }
    finally { release(); }
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const value = "x".repeat(192_000);
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput(output) { assert.ok(output === value || remote && output === "done"); }, advance(input) {
    if (remote && input.run.input !== "child") {
      if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "done", state: null },
        actions: [{ key: "child", kind: "agent", target: agentRef, input: "child", config: null }], wait: { all: ["child"] } };
      assert.deepEqual(input.wake.facts[0]!.outcome, { kind: "succeeded", value });
      return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    }
    return { kind: "complete", outcome: { kind: "succeeded", value }, remainingActions: "cancel" };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "completion-without-duplicate-encoding", agent: agentRef, input: null, config: null });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "completed Run", 4000)
    .catch(error => { t.diagnostic(JSON.stringify({ failed: [...failed], stages: f.observer.query("SELECT kind,stage FROM work_items"),
      blocked: f.observer.query("SELECT json_extract(snapshot_json,'$.blocked') blocked FROM runs"), validation: f.observer.query("SELECT report_json FROM validation_jobs") })); throw error; });
  await eventually(() => f.inspectRecovery().storage.frozen === false, "Core recovery released the original handoff", 4000);
  assert.deepEqual((await client.client.getRun({ runID: receipt.runID })).outcome, { kind: "succeeded", value: remote ? "done" : value });
  const child = remote && f.observer.query("SELECT id,parent_action_id FROM runs WHERE parent_action_id IS NOT NULL")[0]!;
  const completedID = child ? child.id as string : receipt.runID;
  const record = f.observer.query("SELECT request_json FROM history WHERE type='core.complete' AND subject_id=?", [completedID])[0]!;
  assert.ok(Buffer.byteLength(record.request_json as string) < 8000);
  const snapshot = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [completedID])[0]!.snapshot_json as string;
  assert.ok(Buffer.byteLength(snapshot) < 4000);
  assert.equal(JSON.parse(snapshot).snapshotFormat, "run-outcome-ref-v1");
  const candidate = f.observer.query("SELECT c.decision_json,j.report_json FROM frame_candidates c JOIN frames f ON f.id=c.frame_id JOIN driver_jobs j ON j.id=f.id WHERE f.run_id=?", [completedID])[0]!;
  assert.ok(Buffer.byteLength(candidate.decision_json as string) < 4000);
  assert.ok(Buffer.byteLength(candidate.report_json as string) < 4000);
  assert.equal(candidate.decision_json, candidate.report_json, "candidate reuses the accepted Driver source");
  const source = JSON.parse(candidate.report_json as string);
  const chunks = f.observer.query("SELECT count(*) n,max(length(payload_blob)) largest FROM value_chunks WHERE value_id=?", [source.value.id])[0]!;
  assert.ok(Number(chunks.n) > 1); assert.ok(Number(chunks.largest) <= 65_536);
  source.value.digest = "0".repeat(64);
  assert.throws(() => readDriverValue(f.observer, JSON.stringify(source)), /Invalid Driver conclusion source/);
  for (const event of f.observer.query("SELECT data_json FROM history WHERE subject_id=? AND type IN ('run.completed','run.decision_committed')", [completedID])) {
    assert.ok(Buffer.byteLength(event.data_json as string) < 4000);
    assert.equal(JSON.parse(event.data_json as string).encoding, "run-result-history-v1");
  }
  assert.equal(injected, fault !== "none");
  const stored = JSON.parse(record.request_json as string);
  assert.equal(stored.encoding, "core-completion-ref-v1");
  stored.sources.decision.digest = "0".repeat(64);
  assert.throws(() => readCompletionRequest(f.observer, completedID, JSON.stringify(stored)), /Completion source content changed/);
  const history = await client.client.getHistory({ subject: { kind: "run", runID: completedID }, limit: 100 });
  assert.deepEqual((history.items.find(event => event.type === "run.completed")!.data as { outcome: unknown }).outcome, { kind: "succeeded", value });
  if (child) {
    const action = await client.client.getAction({ actionID: child.parent_action_id as string });
    assert.deepEqual(action.outcome, { kind: "succeeded", value }); assert.deepEqual(action.latestObservation!.result, action.outcome);
    const row = f.observer.query("SELECT snapshot_json,outcome_json FROM actions WHERE id=?", [action.id])[0]!;
    assert.ok(Buffer.byteLength(row.snapshot_json as string) < 4000); assert.equal(row.outcome_json, '{"kind":"succeeded"}');
    assert.equal(f.observer.query("SELECT snapshot_json FROM action_observations WHERE action_id=?", [action.id])[0]!.snapshot_json, "null");
  }
  await worker.close(); await f.restart();
  const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual((await reopened.client.getRun({ runID: receipt.runID })).outcome, { kind: "succeeded", value: remote ? "done" : value });
  if (child) assert.deepEqual((await reopened.client.getAction({ actionID: child.parent_action_id as string })).outcome, { kind: "succeeded", value });
});
