import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type AdvanceInput, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T11 SDK two-Capacity batch suspends, consumes fixed results and completes with queryable checkpoint", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction"); f.auth.replace(credentials);
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t11-e2e-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  const frames: AdvanceInput[] = [], executeTrace: { actionID: string; attemptID: string; input: unknown }[] = [];
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeTrace.push({ actionID: context.actionID, attemptID: context.attemptID, input });
    await context.saveCheckpoint({ input, checkpoint: "saved" });
    const response = await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    assert.equal(response.status, 200);
    const effect = await response.json() as { id: string };
    return { payload: { kind: "succeeded", value: input }, evidence: { receiptID: effect.id }, measurements: [{ name: "executions", value: 1, unit: "count" }] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    frames.push(structuredClone(input));
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "after-batch", state: { step: 1 } }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"], timeoutMs: 5000 } };
    assert.equal(input.wake.kind, "results");
    const facts = input.wake.kind === "results" ? input.wake.facts : [];
    return { kind: "complete", outcome: { kind: "succeeded", value: facts.map(fact => fact.actionKey) }, remainingActions: "cancel" };
  } });
  await target.start(); await origin.start();
  const request = { requestKey: "t11-two-action", agent: agentRef, input: "input", config: null, limits: { maxFrames: 2 } };
  const receipt = await client.client.submit(request);
  await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).lifecycle === "completed" || false;
  }, "multi-step Run completes");
  assert.deepEqual(await client.client.submit(request), receipt);
  const run = await client.client.getRun({ runID: receipt.runID });
  assert.equal(run.frameCount, 2); assert.equal(run.rootActionCount, 2); assert.equal(run.outcome?.kind, "succeeded");
  assert.equal(frames.length, 2); assert.equal(frames[0]!.wake.kind, "start"); assert.equal(frames[1]!.wake.kind, "results");
  assert.deepEqual(frames[1]!.continuation, { entry: "after-batch", state: { step: 1 } });
  if (frames[1]!.wake.kind === "results") assert.deepEqual(frames[1]!.wake.facts.map(fact => fact.actionKey), ["one", "two"]);
  const durableFrames = f.observer.query("SELECT * FROM frames WHERE run_id=? ORDER BY number", [receipt.runID]);
  assert.equal(durableFrames.length, 2); assert(durableFrames.every(frame => frame.state === "committed"));
  assert.deepEqual(JSON.parse(durableFrames[1]!.input_json as string), frames[1]);
  assert.equal(f.observer.query("SELECT * FROM frame_facts WHERE frame_id=?", [durableFrames[1]!.id as string]).length, 2);
  const wait = f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID])[0]!;
  assert.equal(wait.winner, "results");
  const actions = f.observer.query("SELECT * FROM actions WHERE run_id=? ORDER BY action_key", [receipt.runID]);
  assert.equal(actions.length, 2); assert.equal(executeTrace.length, 2);
  const actionEvidence: { actionID: string; attemptID: string | null; outcome: string | null; observationID: string | null; acceptedAsOutcome: boolean | null }[] = [];
  for (const row of actions) {
    const action = await client.client.getAction({ actionID: row.id as string });
    assert.deepEqual(action.checkpoint, { revision: 1, value: { input: action.original.key, checkpoint: "saved" } });
    assert.equal(action.outcome?.kind, "succeeded"); assert.equal(action.latestObservation?.acceptedAsOutcome, true);
    assert.equal(action.executionCount, 1);
    actionEvidence.push({ actionID: action.id, attemptID: action.latestAttempt?.id ?? null, outcome: action.outcome?.kind ?? null, observationID: action.latestObservation?.id ?? null, acceptedAsOutcome: action.latestObservation?.acceptedAsOutcome ?? null });
  }
  const transitions = f.observer.query("SELECT type,operation_id FROM history WHERE subject_id=? AND type IN ('core.start','core.suspend','core.resume','core.complete') ORDER BY sequence", [receipt.runID]);
  assert.deepEqual(transitions.map(row => row.type), ["core.start", "core.suspend", "core.resume", "core.complete"]);
  assert(transitions.every(row => typeof row.operation_id === "string" && row.operation_id.length > 0));
  assert.equal(provider.records().requests.length, 2); assert.equal(provider.records().effects.length, 2);
  t.diagnostic(`T11 evidence ${JSON.stringify({ submitRequestKey: request.requestKey, runID: receipt.runID, frameIDs: durableFrames.map(frame => frame.id), waitID: wait.id, winner: wait.winner, actions: actionEvidence, coreOperations: transitions, providerRequests: provider.records().requests.length, providerEffects: provider.records().effects.length, providerReceiptIDs: provider.records().effects.map(effect => effect.id), runOutcome: run.outcome?.kind })}`);
});
