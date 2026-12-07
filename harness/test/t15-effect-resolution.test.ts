import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { connectHarness, type ActionView, type CapacityDefinition, type Reconciliation, type RunView } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture, rejects } from "./fixtures/node.js";
import { batch, write } from "./fixtures/storage.js";

function credentials() {
  const values = nodeCredentials(); values[0]!.grant.operations.push("client.requestCancel");
  values.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resolveAction", "admin.recheckAction", "client.getAction", "client.getCommand"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: capacityRef.id }, { kind: "agent", id: agentRef.id }] } });
  return values;
}

test("T15 Agent Action resolution has a durable INVALID_ARGUMENT receipt without Capacity work", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120000, assignmentTTLms: 20000 }); f.auth.replace(credentials());
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 2, actions: 1 } });
  const childRef = { ...agentRef, version: "2" };
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: null, config: null }], wait: { all: ["child"] } }; } });
  node.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, async advance() { await held; return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" }; } });
  try {
    await node.start(); const submitted = await client.client.submit({ requestKey: "agent-resolution", agent: agentRef, input: null, config: null });
    const row = await eventually(() => f.observer.query("SELECT id FROM actions WHERE run_id=?", [submitted.runID])[0], "Agent Action");
    const action = await admin.client.getAction({ actionID: row.id as string });
    const request = { requestKey: "settle-agent", actionID: action.id, expectedRevision: action.revision, resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: "operator" }, measurements: [] }, evidence: { receipt: "provider" } };
    await assert.rejects(admin.admin.resolveAction(request), rejects("INVALID_ARGUMENT"));
    const receipt = await admin.client.getCommand({ requestKey: request.requestKey });
    assert(receipt);
    assert.equal(receipt.status, "rejected"); assert.equal(receipt.error?.code, "INVALID_ARGUMENT");
    await assert.rejects(admin.admin.resolveAction(request), rejects("INVALID_ARGUMENT"));
    await assert.rejects(admin.admin.resolveAction({ ...request, evidence: { receipt: "changed" } }), rejects("REQUEST_CONFLICT"));
    await assert.rejects(admin.admin.recheckAction({ requestKey: request.requestKey, actionID: action.id, expectedRevision: action.revision, reason: "different operation" }), rejects("REQUEST_CONFLICT"));
    const recheck = { requestKey: "recheck-agent", actionID: action.id, expectedRevision: action.revision, reason: "manage the child instead" };
    await assert.rejects(admin.admin.recheckAction(recheck), rejects("INVALID_ARGUMENT"));
    const recheckReceipt = await admin.client.getCommand({ requestKey: recheck.requestKey });
    assert(recheckReceipt); assert.equal(recheckReceipt.error?.code, "INVALID_ARGUMENT");
    assert.equal(f.observer.query("SELECT id FROM work_items WHERE kind='action' AND subject_id=?", [action.id]).length, 0);
    assert.equal(f.observer.query("SELECT request_key FROM commands WHERE principal_id='admin' AND request_key=?", [request.requestKey]).length, 1);
    assert.equal(f.observer.query("SELECT id FROM action_observations WHERE action_id=?", [action.id]).length, 0);
  } finally { release(); }
});

async function cancelledFixture(t: TestContext, options: { held?: boolean; invalidOutput?: boolean } = {}) {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120000, assignmentTTLms: 5000 }); f.auth.replace(credentials());
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-effect-resolution-"));
  const provider = new ExternalEffectStore(join(directory, "effect.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let conclusion: Reconciliation = { kind: "settled", result: { kind: "succeeded", value: "known" } };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 } });
  const capacity: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() { if (options.invalidOutput) throw new Error("invalid output"); }, async execute() {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "effect", value: "performed" }) });
    if (options.held) await held;
    throw new Error("response lost after provider commit");
  }, async reconcile() { return { payload: conclusion, evidence: { receipt: provider.records().effects[0]!.id }, measurements: [] }; } };
  node.registerCapacity(capacity, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start(); const submitted = await client.client.submit({ requestKey: "cancel-effect-resolution", agent: agentRef, input: null, config: null, limits: { maxFrames: 1, maxExecutionsPerAction: 1 } });
  const readAction = () => {
    const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [submitted.runID])[0];
    return row ? JSON.parse(row.snapshot_json as string) as ActionView : undefined;
  };
  await eventually(() => options.held ? provider.records().effects.length === 1 : readAction()?.blocked || false, "execute effect and completion boundary");
  await client.client.requestCancel({ requestKey: "cancel", runID: submitted.runID, reason: "stop" });
  const before = await eventually(() => { const action = readAction(); return action?.outcome?.kind === "cancelled" && action.blocked ? action : false; }, "cancelled Action");
  const beforeRun = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; const run = row && JSON.parse(row.snapshot_json as string) as RunView; return run?.outcome?.kind === "cancelled" ? run : false; }, "cancelled Run");
  if (options.held) {
    f.clock.advance(5001);
    const replacement = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    replacement.registerCapacity(capacity, { create() { return {}; } }); await replacement.start();
  }
  async function settle(key = "settle") {
    const request = { requestKey: key, actionID: before.id, expectedRevision: readAction()!.revision, resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: "known" }, measurements: [] }, evidence: { receipt: provider.records().effects[0]!.id } };
    return { request, result: await admin.admin.resolveAction(request) };
  }
  async function recheck(key = "recheck") {
    const current = readAction()!;
    const request = { requestKey: key, actionID: current.id, expectedRevision: current.revision, reason: "query the completed provider effect" };
    const receipt = await admin.admin.recheckAction(request);
    const result = await eventually(() => { const action = readAction(); return action?.latestObservation?.source === "reconcile" && action.latestObservation.id !== current.latestObservation?.id ? action : false; }, "new reconcile observation");
    return { request, receipt, result };
  }
  function mutate(operationID: string, writes: CommitBatch["writes"] = [], kind = "test.committed") {
    const store = new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    try { store.commit({ ...batch(operationID, writes), kind, subjectID: before.id }); } finally { store.close(); }
  }
  function invariants(result: ActionView) {
    assert.deepEqual(result.outcome, before.outcome); assert.equal(result.settledAt, before.settledAt);
    assert.equal(result.latestObservation?.acceptedAsOutcome, false);
    const run = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]!.snapshot_json as string) as RunView;
    assert.equal(run.completedAt, beforeRun.completedAt); assert.equal(run.frameCount, beforeRun.frameCount); assert.deepEqual(run.outcome, beforeRun.outcome);
    assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM history WHERE type='attempt.execute_dispatched' AND subject_id=?", [before.id])[0]!.n, 1);
  }
  return { ...f, admin, before, beforeRun, readAction, settle, recheck, mutate, invariants, release, conclusion(value: Reconciliation) { conclusion = value; } };
}

for (const source of ["operator", "reconcile"] as const) test(`T15 ${source} closes a known cancelled effect, preserving terminal identity and replay`, { timeout: 15000 }, async t => {
  const f = await cancelledFixture(t);
  try {
    if (source === "operator") {
      const { request, result } = await f.settle(); assert.equal(result.blocked, null); f.invariants(result);
      const count = f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=?", [result.id])[0]!.n;
      assert.deepEqual(await f.admin.admin.resolveAction(request), result);
      assert.equal(f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=?", [result.id])[0]!.n, count);
    } else {
      const { request, receipt, result } = await f.recheck(); assert.equal(result.blocked, null); f.invariants(result);
      const count = f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=?", [result.id])[0]!.n;
      assert.deepEqual(await f.admin.admin.recheckAction(request), receipt);
      assert.equal(f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=?", [result.id])[0]!.n, count);
    }
  } finally { f.release(); }
});

for (const first of ["retryable", "unresolved"] as const) test(`T15 ${first} then settled can close the same cancelled effect`, { timeout: 15000 }, async t => {
  const f = await cancelledFixture(t);
  try {
    f.conclusion(first === "retryable" ? { kind: "retryable" } : { kind: "unresolved", reason: { code: "PROVIDER_PENDING", message: "provider query pending", details: null } });
    const pending = (await f.recheck("first")).result; assert.notEqual(pending.blocked, null); f.invariants(pending);
    const retry = { requestKey: "cancelled-retry", actionID: pending.id, expectedRevision: pending.revision, resolution: { kind: "allow_retry" as const }, evidence: { receipt: "provider" } };
    await assert.rejects(f.admin.admin.resolveAction(retry), rejects("ACTION_TERMINAL"));
    await assert.rejects(f.admin.admin.resolveAction(retry), rejects("ACTION_TERMINAL"));
    f.conclusion({ kind: "settled", result: { kind: "succeeded", value: "known" } });
    const final = (await f.recheck("second")).result; assert.equal(final.blocked, null); f.invariants(final);
  } finally { f.release(); }
});

for (const source of ["operator", "reconcile"] as const) for (const scenario of ["in-flight", "invalid-output", "conflict"] as const) test(`T15 ${source} preserves cancelled unknown effect: ${scenario}`, { timeout: 15000 }, async t => {
  const f = await cancelledFixture(t, { held: scenario === "in-flight", invalidOutput: scenario === "invalid-output" });
  try {
    if (scenario === "conflict") f.mutate("conflicting-return", [], "action.report_conflict");
    const result = source === "operator" ? (await f.settle()).result : (await f.recheck()).result;
    assert.notEqual(result.blocked, null); f.invariants(result);
    assert.equal(result.latestObservation?.validated, scenario !== "invalid-output");
    if (scenario === "in-flight") assert.equal(f.observer.query("SELECT id FROM action_reports WHERE action_id=? AND phase='execute'", [result.id]).length, 0);
  } finally { f.release(); }
});

test("T15 effect proof is rechecked against a conflict introduced at the commit boundary", { timeout: 15000 }, async t => {
  const f = await cancelledFixture(t); const original = SQLiteStore.prototype.commit; let injected = false;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (!injected && input.kind === "action.resolve_applied" && input.writes.some(write => write.sql === "CHECK_ACTION_EFFECT_RECONCILED")) {
      injected = true;
      original.call(this, { ...batch("late-conflicting-return", []), kind: "action.report_conflict", subjectID: f.before.id });
    }
    return original.call(this, input);
  });
  try {
    const { result } = await f.settle(); assert(injected); assert.notEqual(result.blocked, null); f.invariants(result);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=? AND source='operator'", [result.id])[0]!.n, 1);
  } finally { f.release(); }
});

test("T15 an extra unprocessed execute report cannot close or prevent recording a cancelled observation", { timeout: 15000 }, async t => {
  const f = await cancelledFixture(t);
  try {
    const prior = f.observer.query("SELECT * FROM business_attempts WHERE action_id=?", [f.before.id])[0]!;
    const attemptID = randomUUID(), reportID = randomUUID();
    f.mutate("extra-unprocessed-execute", [
      write("INSERT INTO business_attempts(id,action_id,number,epoch,node_id,worker_principal_id,incarnation,started_at) VALUES(?,?,?,?,?,?,?,?)", [attemptID, f.before.id, 2, 2, prior.node_id as string, prior.worker_principal_id as string, prior.incarnation as string, 1000]),
      write("INSERT INTO action_attempt_state(attempt_id,action_id,mode,recovering,stage,execute_dispatched,dispatch_request_id) VALUES(?,?,?,?,?,?,?)", [attemptID, f.before.id, "automatic-recovery", 1, "execute", 1, "other-dispatch"]),
      write("INSERT INTO action_reports(id,action_id,attempt_id,phase,assignment_id,report_json,authority_json,received_at) VALUES(?,?,?,?,?,?,?,?)", [reportID, f.before.id, attemptID, "execute", attemptID, { json: { kind: "diagnostic", code: "CAPACITY_THROWN", phase: "execute" } }, null, 1000]),
      write("UPDATE report_processing SET state=? WHERE report_id=? AND state=?", ["deferred", reportID, "new"]),
    ]);
    const { result } = await f.settle(); assert.notEqual(result.blocked, null); f.invariants(result);
    assert.equal(result.latestObservation?.source, "operator");
  } finally { f.release(); }
});
