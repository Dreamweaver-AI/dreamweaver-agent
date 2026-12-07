import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T09 real-time progress and metric callbacks may throw without changing business result or checkpoint", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-progress-effects-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let progressCalls = 0, metricCalls = 0, actionID = "", executeCalls = 0;
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const executor = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = executor.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 }, onProgress(event) { progressCalls++; assert.equal(event.value, "ephemeral-progress-marker"); throw new Error("observer failure"); }, onMetric(event) { metricCalls++; assert.equal(event.sample.name, "ephemeral-metric-marker"); throw new Error("observer failure"); } });
  target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++; actionID = context.actionID;
    context.reportProgress("ephemeral-progress-marker"); context.reportMetric({ name: "ephemeral-metric-marker", value: 42, unit: "count" });
    const response = await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    assert.equal(response.status, 200);
    return { payload: { kind: "succeeded", value: input }, evidence: { provider: "independent" }, measurements: [{ name: "durable-report-sample", value: 1, unit: "count" }] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start" ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } } : { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" }; } });
  await target.start(); await node.start(); const submitted = await client.client.submit({ requestKey: "ephemeral-observers", agent: agentRef, input: null, config: null });
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "succeeded"; }, "Capacity result commits after callback errors");
  const action = await client.client.getAction({ actionID });
  assert.deepEqual(action.outcome, { kind: "succeeded", value: "fixed" }); assert.deepEqual(action.checkpoint, { revision: 0, value: null });
  assert.equal(progressCalls, 1); assert.equal(metricCalls, 1); assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
  const durable = [f.observer.query("SELECT * FROM actions WHERE id=?", [actionID]), f.observer.query("SELECT * FROM action_reports WHERE action_id=?", [actionID]), f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [actionID]), f.observer.query("SELECT * FROM history WHERE subject_id=?", [actionID]), f.observer.query("SELECT * FROM facts WHERE run_id=?", [submitted.runID])];
  assert.doesNotMatch(JSON.stringify(durable), /ephemeral-progress-marker|ephemeral-metric-marker/);
  assert.deepEqual(action.latestObservation?.measurements, [{ name: "durable-report-sample", value: 1, unit: "count" }]);
});
