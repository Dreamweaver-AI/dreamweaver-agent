import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type BindingContext, type CapacityDefinition, type CapacityContext } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture, rejects } from "./fixtures/node.js";

for (const order of ["cancel-before-dispatch", "cancel-before-report", "report-before-cancel"] as const) test(`T12 ${order} preserves cancellation and real provider evidence`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20000, assignmentTTLms: 5000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getAction", "client.getCommand"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t12-effects-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")); const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  const originalCommit = SQLiteStore.prototype.commit;
  if (order === "report-before-cancel") t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind === "core.resume") throw harnessError("REVISION_CONFLICT", "test result-before-cancel barrier");
    return originalCommit.call(this, batch);
  });
  let release!: () => void, created: BindingContext | undefined, actionContext: CapacityContext | undefined, checkpointRejected = false, executeCalls = 0, reconcileCalls = 0, disposeCalls = 0, driverCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++; actionContext = context;
    const response = await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    assert.equal(response.status, 200);
    if (order === "cancel-before-report") {
      await gate; // The provider effect has already been dispatched; it cannot be undone by signal.
      try { await context.saveCheckpoint({ afterCancel: true }); } catch { checkpointRejected = true; }
    }
    return { payload: { kind: "succeeded", value: input }, evidence: { provider: "independent" }, measurements: [{ name: "done", value: 1, unit: "count" }] };
  }, async reconcile() { reconcileCalls++; throw new Error("ordinary cancellation must not reconcile"); } };
  const a = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const b = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = a.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = b.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { async create(context) { created = context; if (order === "cancel-before-dispatch") await gate; return {}; }, dispose() { disposeCalls++; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { driverCalls++; return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"], timeoutMs: 500 } }; } });
  try {
    await target.start(); await origin.start();
    const submitted = await client.client.submit({ requestKey: order, agent: agentRef, input: "input", config: null });
    const actionID = (await eventually(() => created?.actionID, "dependency create"));
    if (order !== "cancel-before-dispatch") await eventually(() => provider.records().requests.length === 1, "provider received dispatched request");
    if (order === "report-before-cancel") await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "succeeded"; }, "result commits before cancellation");
    const waiting = f.observer.query("SELECT * FROM waits WHERE run_id=?", [submitted.runID])[0]!;
    if (order !== "report-before-cancel") assert.equal(waiting.winner, null);
    const first = await client.client.requestCancel({ requestKey: `cancel-${order}`, runID: submitted.runID, reason: null });
    assert.equal(first.cancelRequested, true); assert.equal(first.cancellation?.source, "client"); assert.equal(first.cancellation?.reason, null);
    const replay = await client.client.requestCancel({ requestKey: `cancel-${order}`, runID: submitted.runID, reason: null });
    assert.deepEqual(replay.cancellation, first.cancellation);
    if (order === "cancel-before-dispatch") {
      const command = await client.client.getCommand({ requestKey: `cancel-${order}` });
      assert.equal(command?.operation, "cancel"); assert.equal(command?.status, "applied"); assert.deepEqual(command?.result, first);
      await assert.rejects(client.client.requestCancel({ requestKey: `cancel-${order}`, runID: submitted.runID, reason: "changed" }), rejects("REQUEST_CONFLICT"));
      await assert.rejects(client.client.requestCancel({ requestKey: `cancel-${order}`, runID: `${submitted.runID}-different`, reason: null }), rejects("REQUEST_CONFLICT"));
      await assert.rejects(client.client.submit({ requestKey: `cancel-${order}`, agent: agentRef, input: "input", config: null }), rejects("REQUEST_CONFLICT"));
      const revoked = nodeCredentials(); revoked[0]!.grant.operations = revoked[0]!.grant.operations.filter(op => op !== "client.requestCancel"); f.auth.replace(revoked);
      await assert.rejects(client.client.requestCancel({ requestKey: `cancel-${order}`, runID: submitted.runID, reason: null }), rejects("FORBIDDEN"));
      f.auth.replace(credentials);
    }
    const later = await client.client.requestCancel({ requestKey: `later-${order}`, runID: submitted.runID, reason: "later reason" });
    assert.deepEqual(later.cancellation, first.cancellation);
    if (order === "cancel-before-report") {
      const initial = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; const value = row && JSON.parse(row.snapshot_json as string); return value?.outcome?.kind === "cancelled" ? value : false; }, "cancelled Action retains unresolved effect");
      assert.equal(initial.blocked?.code, "RECONCILIATION_REQUIRED");
    }
    if (order !== "report-before-cancel") f.clock.advance((waiting.deadline_at as number) - f.clock.now());
    if (order === "cancel-before-report") await eventually(() => actionContext?.signal.aborted || false, "cancel aborts active Capacity context");
    release();
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "Run control cancellation completed");
    if (order === "cancel-before-report") await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; return row && JSON.parse(row.snapshot_json as string).latestObservation?.result?.kind === "succeeded"; }, "late success report remains observable");
    const run = await client.client.getRun({ runID: submitted.runID }); const action = await client.client.getAction({ actionID });
    assert.deepEqual(run.outcome, { kind: "cancelled", reason: null }); assert.deepEqual(run.cancellation, first.cancellation);
    assert.equal(run.frameCount, 1); assert.equal(driverCalls, 1); assert.equal(reconcileCalls, 0);
    if (order === "cancel-before-dispatch") { assert.equal(executeCalls, 0); assert.equal(provider.records().requests.length, 0); assert.equal(action.executionCount, 0); assert.equal(action.blocked, null); }
    else { assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1); }
    if (order === "cancel-before-report") { assert(checkpointRejected); assert.equal(action.checkpoint.revision, 0); assert.equal(action.outcome?.kind, "cancelled"); assert.equal(action.latestObservation?.result?.kind, "succeeded"); assert.equal(action.latestObservation?.acceptedAsOutcome, false); assert.equal(action.outcomeObservationID, null); assert.equal(action.blocked, null); }
    if (order === "report-before-cancel") assert.equal(action.outcome?.kind, "succeeded");
    if (order !== "report-before-cancel") {
      assert.equal(f.observer.query("SELECT winner FROM waits WHERE id=?", [waiting.id as string])[0]!.winner, null);
      const facts = f.observer.query("SELECT outcome_json FROM facts WHERE action_id=?", [actionID]);
      assert(facts.every(fact => JSON.parse(fact.outcome_json as string).kind === "cancelled"));
    }
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.resume", submitted.runID]).length, 0);
    await eventually(() => disposeCalls >= 1, "dependency disposal");
    if (order === "cancel-before-report") t.diagnostic(`T12 evidence ${JSON.stringify({ submitRequestKey: order, cancelRequestKey: `cancel-${order}`, runID: submitted.runID, actionID, attemptID: action.latestAttempt?.id ?? null, frameIDs: f.observer.query("SELECT id FROM frames WHERE run_id=? ORDER BY number", [submitted.runID]).map(frame => frame.id), waitID: waiting.id, winner: waiting.winner, runOutcome: run.outcome?.kind, actionOutcome: action.outcome?.kind, observationID: action.latestObservation?.id ?? null, observationResult: action.latestObservation?.result?.kind ?? null, acceptedAsOutcome: action.latestObservation?.acceptedAsOutcome ?? null, providerRequests: provider.records().requests.length, providerEffects: provider.records().effects.length, providerReceiptIDs: provider.records().effects.map(effect => effect.id) })}`);
  } finally { release(); }
});

test("T12 a committed complete wins over a later cancellation", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" }; } });
  await node.start(); const submitted = await client.client.submit({ requestKey: "complete-first", agent: agentRef, input: null, config: null });
  await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", submitted.runID])[0], "Core complete before cancellation");
  const result = await client.client.requestCancel({ requestKey: "too-late", runID: submitted.runID, reason: "late" });
  assert.deepEqual(result.outcome, { kind: "succeeded", value: "done" }); assert.equal(result.cancelRequested, false); assert.equal(result.cancellation, null);
});

test("T12 cancellation wins over a Driver completion held in flight", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  let release!: () => void, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() { calls++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" }; } });
  try {
    await node.start(); const submitted = await client.client.submit({ requestKey: "cancel-before-complete", agent: agentRef, input: null, config: null });
    await eventually(() => calls === 1, "Driver running with unsubmitted decision");
    await client.client.requestCancel({ requestKey: "cancel-running-driver", runID: submitted.runID, reason: "first" });
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "cancel wins while Driver still held");
    release(); await new Promise(resolve => setTimeout(resolve, 50));
    const run = await client.client.getRun({ runID: submitted.runID });
    assert.deepEqual(run.outcome, { kind: "cancelled", reason: "first" }); assert.equal(run.frameCount, 1); assert.equal(calls, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", submitted.runID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [submitted.runID]).length, 0);
  } finally { release(); }
});

test("T12 complete with remainingActions cancel keeps cleanup and a late provider observation", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20000, assignmentTTLms: 5000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t12-completion-effects-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")); const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let release!: () => void, calls = 0, active: CapacityContext | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const executor = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = executor.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    active = context; await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    await gate; return { payload: { kind: "succeeded", value: input }, evidence: { provider: "independent" }, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconciliation"); } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { calls++; return input.wake.kind === "start" ? { kind: "dispatch", continuation: { entry: "timed-out", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"], timeoutMs: 500 } } : { kind: "complete", outcome: { kind: "succeeded", value: "timed-out" }, remainingActions: "cancel" }; } });
  try {
    await target.start(); await node.start();
    const submitted = await client.client.submit({ requestKey: "complete-cancels-remaining", agent: agentRef, input: "input", config: null });
    const wait = await eventually(() => { const row = f.observer.query("SELECT * FROM waits WHERE run_id=?", [submitted.runID])[0]; return row && active && provider.records().requests.length === 1 ? row : false; }, "provider request in flight and wait");
    const actionID = active!.actionID; f.clock.advance((wait.deadline_at as number) - f.clock.now());
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "succeeded"; }, "Run complete before held report");
    const run = await client.client.getRun({ runID: submitted.runID }); assert.deepEqual(run.outcome, { kind: "succeeded", value: "timed-out" }); assert.equal(run.cancelRequested, false);
    await eventually(() => active?.signal.aborted || false, "completion cancellation signals active action");
    release();
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; return row && JSON.parse(row.snapshot_json as string).latestObservation?.result?.kind === "succeeded"; }, "late completion success observation");
    const action = await client.client.getAction({ actionID });
    assert.equal(action.cancellation?.source, "completion"); assert.equal(action.outcome?.kind, "cancelled");
    assert.equal(action.latestObservation?.result?.kind, "succeeded"); assert.equal(action.latestObservation?.acceptedAsOutcome, false);
    assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1); assert.equal(calls, 2);
  } finally { release(); }
});

test("T12 cancellation retains an existing Action block without inventing an unknown effect", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getAction"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t12-blocked-effects-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let checks = 0, calls = 0;
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const executor = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = executor.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity({ ref: capacityRef, validateInput() { if (++checks > 1) throw new Error("execution input no longer valid"); }, validateOutput() {}, async execute(input, context) { calls++; await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) }); return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } }; } });
  await target.start(); await origin.start();
  const submitted = await client.client.submit({ requestKey: "blocked-action-cancel", agent: agentRef, input: null, config: null });
  const blocked = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [submitted.runID])[0]; const value = row && JSON.parse(row.snapshot_json as string); return value?.blocked ? value : false; }, "Action has preexisting execution validation block");
  assert.equal(blocked.blocked.code, "INVALID_ARGUMENT");
  await client.client.requestCancel({ requestKey: "cancel-blocked-action", runID: submitted.runID, reason: "stop" });
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [blocked.id])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "blocked Action cleaned up");
  const action = await client.client.getAction({ actionID: blocked.id });
  assert.deepEqual(action.blocked, blocked.blocked); assert.equal(action.executionCount, 0); assert.equal(calls, 0); assert.equal(provider.records().requests.length, 0);
});
