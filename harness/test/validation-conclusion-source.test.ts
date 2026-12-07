import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { NodeService } from "../src/capacity/index.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const loseConfirmation of [false, true]) test(`large validation rewrite reuses one committed conclusion / ${loseConfirmation ? "lost-confirmation" : "normal"}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const policyRef = { id: "test.policy", version: "1" }, value = { text: "v".repeat(70000) };
  let calls = 0, rewrites = 0, armed = false, injected = false;
  const failures = new Map<string, string>(), commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind !== "validation.reported") return commit.call(this, batch);
    const restore = setWholeJsonLimitForTest(65536); armed = loseConfirmation && !injected && ((batch.request as any).conclusionSource !== undefined || (batch.request as any).conclusion?.rewritten !== undefined);
    try { return commit.call(this, batch); } catch (error) {
      failures.set(batch.kind, String(error));
      if ((error as any).info?.code === "REQUEST_CONFLICT") {
        const prior = this.query("SELECT request_json FROM history WHERE operation_id=?", [batch.operationID])[0];
        t.diagnostic(JSON.stringify({ incoming: batch.request, prior: prior?.request_json }));
      }
      throw error;
    } finally { restore(); armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; exec.call(this, sql); throw new Error("lost validation conclusion confirmation"); }
    return exec.call(this, sql);
  });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }] });
  node.registerPolicy({ ref: policyRef, rewrite(request) { rewrites++; return { ...request, input: value }; }, authorize() { return true; } });
  node.registerCapacity({ ref: capacityRef, validateInput(input) { assert.deepEqual(input, value); }, validateOutput() {}, async execute(input) {
    calls++; assert.deepEqual(input, value); return { payload: { kind: "succeeded", value: true }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    return input.wake.kind === "start" ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }
      : { kind: "complete", outcome: { kind: "succeeded", value: true }, remainingActions: "cancel" };
  } });
  await node.start(); const receipt = await client.client.submit({ requestKey: "large-rewrite", agent: agentRef, input: null, config: null });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "rewritten Action completes", 5000)
    .catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], recovery: f.inspectRecovery() })); throw error; });
  assert.equal(calls, 1); assert.equal(rewrites, 1); assert.equal(injected, loseConfirmation);
  const row = f.observer.query("SELECT report_json FROM validation_jobs WHERE json_extract(payload_json,'$.phase')='rewrite'")[0]!;
  assert.ok(Buffer.byteLength(row.report_json as string) < 4096);
  const source = JSON.parse(row.report_json as string); assert.equal(source.encoding, "validation-conclusion-ref-v1");
  assert.equal(f.observer.query("SELECT id FROM value_manifests WHERE id LIKE 'validation-conclusion:%'").length, 1);
  assert.equal(f.observer.query("SELECT value_id FROM validation_value_staging").length, 0);
  for (const record of f.observer.query("SELECT request_json,result_json FROM history WHERE type='validation.reported' AND json_extract(request_json,'$.conclusionSource.encoding')='validation-conclusion-ref-v1'")) {
    assert.ok(Buffer.byteLength(record.request_json as string) < 4096); assert.ok(Buffer.byteLength(record.result_json as string) < 4096);
  }
  if (!loseConfirmation) {
    const attached = new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    try {
      const service = new NodeService(attached, { clock: f.clock }, () => {}, 8);
      const action = { key: "one", kind: "capacity", target: capacityRef, input: null, config: null };
      await assert.rejects(Promise.resolve(service.handle({ method: "report", params: { nodeID: "node-a", incarnation: "new-source", assignment: {
        jobID: "not-an-accepted-receipt", roundID: "new-round", assignmentID: "new-assignment", assignmentEpoch: 1, nodeID: "node-a", incarnation: "new-source", deadlineAt: 11000, roundDeadlineAt: 31000,
        payload: { kind: "agent", ref: agentRef, phase: "rewrite", value: [action], config: null, principalID: "alice", operation: "client.submit", context: null },
      }, conclusion: { valid: true, issue: null, rewritten: [{ ...action, input: "x".repeat(9) }] } } } as any, "worker")), (error: any) => error.info?.code === "LIMIT_EXCEEDED");
    } finally { attached.close(); }
  }
  await worker.close(); await f.restart();
  const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual((await reopened.client.getRun({ runID: receipt.runID })).outcome, { kind: "succeeded", value: true });
});
