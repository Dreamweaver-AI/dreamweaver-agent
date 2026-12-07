import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T10 observation, measurement, result, fact and results winner roll back and commit together", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t10-atomic-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let fail = true, attempts = 0, executeCalls = 0;
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (input.kind !== "report.observed" || !fail) return originalCommit.call(this, input);
    attempts++;
    return originalCommit.call(this, { ...input, writes: [...input.writes, write("UPDATE actions SET revision=revision+0 WHERE id=? AND revision=?", [input.subjectID, -1])] });
  });
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++;
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: "done" }, evidence: { receipt: true }, measurements: [{ name: "units", value: 1, unit: null }] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "observation-atomic", agent: agentRef, input: "input", config: null });
    await eventually(() => attempts > 0, "observation final write failure");
    const actionRow = f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID])[0]!;
    const action = JSON.parse(actionRow.snapshot_json as string);
    const wait = f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID])[0]!;
    assert.equal(action.outcome, null); assert.equal(action.latestObservation, null); assert.equal(wait.winner, null);
    assert.equal(f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [action.id]).length, 0);
    assert.equal(f.observer.query("SELECT * FROM action_measurements").length, 0);
    assert.equal(f.observer.query("SELECT * FROM facts WHERE action_id=?", [action.id]).length, 0);
    assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind=? AND subject_id=?", ["run", receipt.runID])[0]!.stage, "waiting");
    assert.equal(provider.records().requests.length, 1);
    fail = false;
    await eventually(() => f.observer.query("SELECT winner FROM waits WHERE id=?", [wait.id as string])[0]?.winner === "results", "results winner committed");
    const settled = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]!.snapshot_json as string);
    const observation = f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [action.id]);
    assert.equal(observation.length, 1); assert.deepEqual(settled.outcome, { kind: "succeeded", value: "done" });
    assert.equal(settled.outcomeObservationID, observation[0]!.id);
    assert.equal(f.observer.query("SELECT * FROM action_measurements WHERE observation_id=?", [observation[0]!.id as string]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM facts WHERE action_id=?", [action.id]).length, 1);
    assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind=? AND subject_id=?", ["run", receipt.runID])[0]!.stage, "wake");
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=? AND operation_id IS NULL", ["wait.resolved", receipt.runID]).length, 1);
    assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 1);
  } finally { fail = false; }
});
