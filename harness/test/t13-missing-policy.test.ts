import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T13 a replacement node missing the fixed Agent Action policy blocks before Driver execution", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20000, assignmentTTLms: 5000 });
  const childRef = { id: agentRef.id, version: "2" }, policyRef = { id: "test.policy", version: "1" };
  let holdStart = true, startAttempts = 0, driverCalls = 0;
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    const request = input.request as { input?: { run?: { parentActionID?: string | null } } };
    if (holdStart && input.kind === "core.start" && request.input?.run?.parentActionID) {
      startAttempts++;
      throw harnessError("REVISION_CONFLICT", "test hold unstarted child while replacing its node");
    }
    return originalCommit.call(this, input);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: { fixed: true } }] });
  const first = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const replacement = worker.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  const policy = { ref: policyRef, authorize() { return true; } };
  origin.registerPolicy(policy); first.registerPolicy(policy);
  const driver = { ref: childRef, validateInput() {}, validateOutput() {}, advance() {
    driverCalls++;
    return { kind: "complete" as const, outcome: { kind: "succeeded" as const, value: "forbidden without fixed policy" }, remainingActions: "cancel" as const };
  } };
  first.registerAgent(driver); replacement.registerAgent(driver);
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: null, config: null }], wait: { all: ["child"] } };
  } });
  try {
    await first.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "missing-agent-policy", agent: agentRef, input: null, config: null });
    await eventually(() => startAttempts > 0, "unstarted child held after admission validation");
    const action = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0]!.snapshot_json as string);
    const lease = f.observer.query("SELECT expires_at FROM business_leases WHERE kind='run' AND subject_id=?", [action.remoteRunID])[0]!;
    assert.equal(f.observer.query("SELECT core_json FROM runs WHERE id=?", [action.remoteRunID])[0]!.core_json, null);
    await first.stop({ mode: "interrupt", timeoutMs: 1000 });
    f.clock.advance((lease.expires_at as number) - f.clock.now());
    holdStart = false;
    await replacement.start();
    const blocked = await eventually(() => {
      const value = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [action.remoteRunID])[0]!.snapshot_json as string);
      return value.blocked || false;
    }, "missing fixed policy is explained");
    assert.equal(blocked.code, "VERSION_UNAVAILABLE");
    assert.equal(driverCalls, 0);
    assert.equal(f.observer.query("SELECT id FROM actions WHERE run_id=?", [action.remoteRunID]).length, 0);
    assert.equal(f.observer.query("SELECT id FROM action_observations WHERE action_id=?", [action.id]).length, 0);
  } finally { holdStart = false; }
});
