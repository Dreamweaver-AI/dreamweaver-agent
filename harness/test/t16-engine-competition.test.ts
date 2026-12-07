import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type AgentDriver, type CapacityContext, type CapacityDefinition, type RunView, type ActionView } from "@dreamweaver_ai/agent/harness";
import type { BusinessLeaseGrant } from "../src/contract/node.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture, nodeRPC } from "./fixtures/node.js";

const agent: AgentDriver = { ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
  if (input.run.input === "probe") return { kind: "complete", outcome: { kind: "succeeded", value: "alive" }, remainingActions: "cancel" };
  return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "done", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
} };

test("T16 two complete recovery Engines fence the loser and retain old executor facts", { timeout: 15_000 }, async t => {
  let releaseOld = () => {}, releaseLoser = () => {};
  t.after(() => { releaseOld(); releaseLoser(); });
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 10_000 });
  const provider = new ExternalEffectStore(join(f.directory, "provider.sqlite")), server = await startEffectServer(provider);
  f.track({ async close() { await server.close(); provider.close(); } });
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
  const loserGate = new Promise<void>(resolve => { releaseLoser = resolve; });
  let oldContext: CapacityContext | undefined, loserContext: CapacityContext | undefined, winnerContext: CapacityContext | undefined;
  let executeCalls = 0, oldReturned = false, loserReturned = false;
  const sessions: Awaited<ReturnType<typeof connectHarness>>[] = [];
  async function startWorker(nodeID: string, capacity: CapacityDefinition) {
    const session = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" })); sessions.push(session);
    const node = session.createNode({ nodeID, concurrency: { runs: 1, actions: 1 } });
    node.registerAgent(agent); node.registerCapacity(capacity, { create() { return {}; } }); await node.start(); return session;
  }
  const common = { ref: capacityRef, validateInput() {}, validateOutput() {} };
  await startWorker("node-a", { ...common, async execute(_input, ctx) {
    executeCalls++;
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: ctx.actionID, value: "real effect", writer: { attemptID: ctx.attemptID, epoch: ctx.attemptNumber, pid: process.pid } }) }).then(response => response.arrayBuffer());
    oldContext = ctx; await oldGate; oldReturned = true;
    return { payload: { kind: "succeeded", value: "old-result" }, evidence: { receipt: provider.records().effects[0]!.id }, measurements: [] };
  }, async reconcile() { throw new Error("original executor must not recover"); } });
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const run = await client.client.submit({ requestKey: "competing-engines", agent: agentRef, input: null, config: null });
  await eventually(() => !!oldContext, "original effect before report");
  const actionID = oldContext!.actionID;
  const originalFrames = f.observer.query("SELECT id,input_json FROM frames WHERE run_id=?", [run.runID]);
  function grant(): BusinessLeaseGrant {
    const row = f.observer.query("SELECT * FROM business_leases WHERE kind='action' AND subject_id=?", [actionID])[0]!;
    return { kind: "action", subjectID: actionID, nodeID: row.node_id as string, workerPrincipalID: row.worker_principal_id as string, incarnation: row.incarnation as string,
      epoch: row.epoch as number, expiresAt: row.expires_at as number, attemptID: row.attempt_id as string, attemptNumber: row.attempt_number as number };
  }
  const oldGrant = grant();
  const original = await f.takeover(); f.clock.advance(10_001);
  await startWorker("node-b", { ...common, async execute() { executeCalls++; throw new Error("recovery cannot re-execute"); }, async reconcile(_input, ctx) {
    loserContext = ctx; await loserGate; loserReturned = true;
    return { payload: { kind: "settled", result: { kind: "succeeded", value: "loser-result" } }, evidence: { receipt: provider.records().effects[0]!.id }, measurements: [] };
  } });
  await eventually(() => !!loserContext, "first complete recovery Engine claims reconciliation");
  const loserGrant = grant();
  const loser = await f.takeover(); f.clock.advance(10_001);
  await startWorker("consumer-node", { ...common, async execute() { executeCalls++; throw new Error("winner must reconcile"); }, async reconcile(_input, ctx) {
    winnerContext = ctx;
    return { payload: { kind: "settled", result: { kind: "succeeded", value: "winner-result" } }, evidence: { receipt: provider.records().effects[0]!.id }, measurements: [] };
  } });
  await eventually(() => { const view = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0]!.snapshot_json as string) as RunView; return view.outcome?.kind === "succeeded"; }, "only current Engine completes the same Run");
  assert(winnerContext); assert(loserContext); assert(oldContext);
  assert.equal(original.inspectRecovery().storage.authority, "superseded"); assert.equal(loser.inspectRecovery().storage.authority, "superseded");
  assert.equal(f.inspectRecovery().storage.authority, "current");
  assert(loserGrant.epoch > oldGrant.epoch); assert(winnerContext.attemptNumber > loserContext.attemptNumber);
  for (const [endpoint, old] of [[original.endpoint, oldGrant], [loser.endpoint, loserGrant]] as const) {
    await assert.rejects(nodeRPC(endpoint, sessions[0]!.binding, "verifyLease", { nodeID: old.nodeID, incarnation: old.incarnation, grant: old }), (error: any) => error.info?.code === "EXECUTION_FENCED");
    await assert.rejects(nodeRPC(f.endpoint, sessions[0]!.binding, "verifyLease", { nodeID: old.nodeID, incarnation: old.incarnation, grant: old }), (error: any) => error.info?.code === "EXECUTION_FENCED");
  }
  // Re-deliver authenticated old facts to the current coordinator: observation is
  // allowed, but neither an old result nor an old reconciliation can replace it.
  for (const [old, phase, value] of [[oldGrant, "execute", "old-result"], [loserGrant, "reconcile", "loser-result"]] as const) {
    const result = { kind: "succeeded", value };
    await nodeRPC(f.endpoint, sessions[0]!.binding, "reportAction", { nodeID: old.nodeID, incarnation: old.incarnation, grant: old, actionID, attemptID: old.attemptID!, assignmentID: old.attemptID!, phase,
      report: { kind: "report", value: { payload: phase === "execute" ? result : { kind: "settled", result }, evidence: { receipt: provider.records().effects[0]!.id }, measurements: [] } } });
  }
  releaseOld(); releaseLoser();
  await eventually(() => oldReturned && loserReturned && f.observer.query("SELECT id FROM action_observations WHERE action_id=?", [actionID]).length === 3, "late reports are observed");
  const action = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]!.snapshot_json as string) as ActionView;
  assert.deepEqual(action.outcome, { kind: "succeeded", value: "winner-result" }); assert.equal(action.executionCount, 1); assert.equal(executeCalls, 1);
  assert.equal(f.observer.query("SELECT id FROM business_attempts WHERE action_id=?", [actionID]).length, 3);
  assert.deepEqual(f.observer.query("SELECT id,input_json FROM frames WHERE run_id=? AND number=1", [run.runID]), originalFrames);
  assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
  assert.equal(provider.records().effects[0]!.reportedWriter?.attemptID, oldContext.attemptID);
  const observations = f.observer.query("SELECT snapshot_json FROM action_observations WHERE action_id=?", [actionID]).map(row => JSON.parse(row.snapshot_json as string));
  assert.equal(observations.filter(value => value.acceptedAsOutcome).length, 1);
  assert.equal(observations.find(value => value.acceptedAsOutcome).result.value, "winner-result");
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID, epochs: [oldGrant.epoch, loserGrant.epoch, winnerContext.attemptNumber], observations: observations.map(value => ({ result: value.result, accepted: value.acceptedAsOutcome })), provider: provider.records() }));
});

test("T16 AbortError after an external effect remains unresolved across restart", { timeout: 10_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 10_000 });
  const provider = new ExternalEffectStore(join(f.directory, "provider.sqlite")), server = await startEffectServer(provider);
  f.track({ async close() { await server.close(); provider.close(); } });
  let executeCalls = 0;
  const capacity: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, ctx) {
    executeCalls++;
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: `${ctx.actionID}:${executeCalls}`, value: "non-idempotent effect", writer: { attemptID: ctx.attemptID, epoch: ctx.attemptNumber, pid: process.pid } }) }).then(response => response.arrayBuffer());
    throw new DOMException("response aborted after effect", "AbortError");
  } };
  async function worker(nodeID: string) {
    const session = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const node = session.createNode({ nodeID, concurrency: { runs: 1, actions: 1 } }); node.registerAgent(agent); node.registerCapacity(capacity, { create() { return {}; } }); await node.start();
  }
  await worker("node-a");
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const run = await client.client.submit({ requestKey: "abort-after-effect", agent: agentRef, input: null, config: null });
  const action = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [run.runID])[0]; const action = row && JSON.parse(row.snapshot_json as string) as ActionView; return action?.blocked ? action : false; }, "AbortError blocks for reconciliation");
  assert.equal(action.blocked?.code, "RECONCILIATION_REQUIRED"); assert.equal(action.outcome, null);
  assert.equal(executeCalls, 1); assert.equal(provider.records().effects.length, 1);
  await f.restart(); f.clock.advance(10_001); await worker("node-b");
  // A completed unrelated task proves the restarted Engine has processed work.
  const fresh = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const probe = await fresh.client.submit({ requestKey: "restart-probe", agent: agentRef, input: "probe", config: null });
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [probe.runID])[0]; return !!(row && JSON.parse(row.snapshot_json as string).outcome); }, "restarted Engine completes an unrelated Run");
  const after = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]!.snapshot_json as string) as ActionView;
  assert.equal(after.outcome, null); assert.equal(after.blocked?.code, "RECONCILIATION_REQUIRED"); assert.equal(after.executionCount, 1);
  assert.equal(provider.records().requests.length, 1); assert.equal(executeCalls, 1);
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: action.id, blocked: after.blocked, provider: provider.records() }));
});
