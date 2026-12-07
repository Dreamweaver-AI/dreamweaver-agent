import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T13 mixed batch survives target shutdown after child completion and before parent resume", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const childRef = { id: "test.child", version: "1" };
  const credentials = nodeCredentials();
  for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: childRef.id });
  credentials[0]!.grant.operations.push("client.getAction"); f.auth.replace(credentials);
  let parentID = "", holdResume = true, rejectedResumes = 0, outputChecks = 0, executeCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (holdResume && batch.kind === "core.resume" && batch.subjectID === parentID) {
      rejectedResumes++; throw harnessError("REVISION_CONFLICT", "test parent resume barrier");
    }
    return commit.call(this, batch);
  });
  const a = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const b = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = a.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = b.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
    executeCalls++; return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  target.registerAgent({ ref: childRef, validateInput() {}, validateOutput(value) { outputChecks++; assert.equal(value, "child-result"); }, async advance() {
    await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "child-result" }, remainingActions: "cancel" };
  } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [
      { key: "capacity", kind: "capacity", target: capacityRef, input: "capacity-result", config: null },
      { key: "child", kind: "agent", target: childRef, input: null, config: null },
    ], wait: { all: ["capacity", "child"] } };
    assert.equal(input.wake.kind, "results");
    return { kind: "complete", outcome: { kind: "succeeded", value: input.wake.facts.map(fact => {
      assert.equal(fact.outcome.kind, "succeeded"); return { kind: fact.outcome.kind, value: fact.outcome.value };
    }) }, remainingActions: "cancel" };
  } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "t13-mixed-offline", agent: agentRef, input: null, config: null }); parentID = receipt.runID;
    const childAction = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=? AND action_key=?", [parentID, "child"])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.remoteRunID ? view : false; }, "mixed batch child mapping");
    release();
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [childAction.remoteRunID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome?.kind === "succeeded" && rejectedResumes > 0; }, "child committed before parent resumes");
    assert.equal(outputChecks, 1); assert.equal(executeCalls, 1);
    assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [parentID]).length, 2);
    await target.stop({ mode: "drain", timeoutMs: 1000 });
    holdResume = false;
    const parent = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [parentID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome?.kind === "succeeded" ? view : false; }, "parent finishes with persisted mixed results");
    assert.deepEqual(parent.outcome.value, [{ kind: "succeeded", value: "capacity-result" }, { kind: "succeeded", value: "child-result" }]);
    assert.equal(parent.rootActionCount, 2); assert.equal(outputChecks, 1); assert.equal(executeCalls, 1);
    assert.equal((await client.client.getAction({ actionID: childAction.id })).remoteRunID, childAction.remoteRunID);
    assert.equal(f.observer.query("SELECT * FROM history WHERE subject_id=? AND type=?", [parentID, "core.resume"]).length, 1);
  } finally { release(); holdResume = false; }
});
