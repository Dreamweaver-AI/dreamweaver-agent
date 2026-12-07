import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, rejects } from "./fixtures/node.js";

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-source-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getAction", "client.getCommand", "client.requestCancel");
  credentials[0]!.grant.definitions.push({ kind: "agent", id: "test.child" });
  credentials[1]!.grant.definitions.push({ kind: "agent", id: "test.child" });
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resolveAction", "client.getAction", "client.getCommand"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: capacityRef.id }, { kind: "agent", id: agentRef.id }] } });
  const authentication = new StaticAuthentication(credentials);
  let service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 8000, maxValueBytes: 4096 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite")); const effectServer = await startEffectServer(provider);
  const resources: { close(): unknown | Promise<unknown> }[] = [];
  t.after(async () => { for (const item of resources.reverse()) await item.close(); observer.close(); await service.close(); await effectServer.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  async function session(token: string) { const result = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => token }); resources.push(result); return result; }
  return { observer, provider, effectServer, session, get endpoint() { return service.endpoint; }, async restart(maxValueBytes: number) { await service.close(); service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 8000, maxValueBytes } }); } };
}

test("T20 a legal operator settlement retains its receipt, observation and original effect", { timeout: 15000 }, async t => {
  const f = await fixture(t); const worker = await f.session("worker-token"), client = await f.session("alice-token"), admin = await f.session("admin-token");
  let executions = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executions++; await fetch(`${f.effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: "done", writer: { attemptID: context.attemptID, epoch: context.attemptNumber, pid: process.pid } }) });
    throw new Error("uncertain external result");
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "oversize-operator-run", agent: agentRef, input: null, config: null });
  const row = await eventually(() => { const value = f.observer.query("SELECT * FROM actions WHERE run_id=?", [run.runID])[0]; return value && JSON.parse(value.snapshot_json as string).blocked ? value : false; }, "uncertain Action blocked");
  const before = await admin.client.getAction({ actionID: row.id as string });
  const request = { requestKey: "oversize-operator", actionID: before.id, expectedRevision: before.revision, resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: "界".repeat(1000) }, measurements: [] }, evidence: { receipt: f.provider.records().effects[0]!.id } };
  const settled = await admin.admin.resolveAction(request, { timeoutMs: 1000 });
  assert.equal(settled.id, before.id); assert.equal(settled.outcome?.kind, "succeeded");
  assert.equal(settled.outcome?.value, request.resolution.result.value);
  assert.deepEqual(settled.latestObservation?.reported, { payload: request.resolution.result, evidence: request.evidence, measurements: [] });
  assert.deepEqual(await admin.admin.resolveAction(request), settled);
  assert.deepEqual((await admin.client.getCommand({ requestKey: request.requestKey }))?.result, settled);
  const badRevision = { ...request, requestKey: "oversize-conflict", expectedRevision: before.revision + 1, evidence: { oversized: "界".repeat(1400) } };
  await assert.rejects(admin.admin.resolveAction(badRevision), rejects("LIMIT_EXCEEDED"));
  assert.equal(await admin.client.getCommand({ requestKey: badRevision.requestKey }), null);
  const after = await admin.client.getAction({ actionID: before.id });
  assert.deepEqual(after, settled); assert.equal(executions, 1); assert.equal(f.provider.records().effects.length, 1); assert.equal(f.provider.records().requests.length, 1);
  assert.equal(f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=? AND source='operator'", [before.id])[0]!.n, 1);
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: before.id, attemptID: before.latestAttempt?.id, requestKey: request.requestKey, provider: f.provider.records() }));
});

test("T20 a legal remote outcome retains the original child, parent and observation", { timeout: 15000 }, async t => {
  const f = await fixture(t); const worker = await f.session("worker-token"), client = await f.session("alice-token");
  let childCalls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "child", kind: "agent", target: { id: "test.child", version: "1" }, input: null, config: null }], wait: { all: ["child"] } }; } });
  node.registerAgent({ ref: { id: "test.child", version: "1" }, validateInput() {}, validateOutput() {}, advance() { childCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: "界".repeat(1000) }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "oversize-remote", agent: agentRef, input: null, config: null });
  const actionRow = await eventually(() => f.observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [run.runID])[0] || false, "parent Action created");
  const original = JSON.parse(actionRow.snapshot_json as string), childID = original.remoteRunID;
  const completed = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [childID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "remote child result committed");
  assert.equal(completed.outcome.kind, "succeeded"); assert.equal(completed.outcome.value, "界".repeat(1000)); assert.equal(childCalls, 1);
  const parentAction = await client.client.getAction({ actionID: original.id });
  assert.equal(parentAction.id, original.id); assert.equal(parentAction.remoteRunID, childID);
  assert.equal(parentAction.outcome?.kind, "succeeded"); assert.equal(parentAction.outcome.value, completed.outcome.value);
  assert.equal(parentAction.latestObservation?.source, "remote"); assert.equal(parentAction.latestObservation.result?.kind, "succeeded");
  assert.equal(parentAction.latestObservation.result.value, completed.outcome.value);
  assert.equal(f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [original.id]).length, 1);
  const cancelled = await client.client.requestCancel({ requestKey: "cancel-completed-child", runID: childID, reason: "cannot replace completion" });
  assert.equal(cancelled.outcome?.kind, "succeeded"); assert.equal(cancelled.outcome.value, completed.outcome.value);
  assert.equal(childCalls, 1);
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: original.id, childRunID: childID, outcomeBytes: Buffer.byteLength(JSON.stringify(completed.outcome)), childCalls }));
});

test("T20 operator receipt replays after restart with a lower value limit", { timeout: 15000 }, async t => {
  const f = await fixture(t); const worker = await f.session("worker-token"), client = await f.session("alice-token"), admin = await f.session("admin-token");
  let executions = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executions++; await fetch(`${f.effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: "done", writer: { attemptID: context.attemptID, epoch: context.attemptNumber, pid: process.pid } }) });
    throw new Error("uncertain result");
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "operator-replay-run", agent: agentRef, input: null, config: null });
  const row = await eventually(() => { const value = f.observer.query("SELECT * FROM actions WHERE run_id=?", [run.runID])[0]; return value && JSON.parse(value.snapshot_json as string).blocked ? value : false; }, "uncertain Action blocked");
  const action = await admin.client.getAction({ actionID: row.id as string });
  const request = { requestKey: "operator-replay", actionID: action.id, expectedRevision: action.revision, resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: "界".repeat(80) }, measurements: [] }, evidence: { receipt: f.provider.records().effects[0]!.id } };
  const first = await admin.admin.resolveAction(request);
  assert.equal(first.outcome?.kind, "succeeded");
  await node.stop({ mode: "interrupt", timeoutMs: 500 }); await f.restart(64);
  const recovered = await f.session("admin-token");
  assert.deepEqual(await recovered.admin.resolveAction(request), first);
  assert.deepEqual((await recovered.client.getCommand({ requestKey: request.requestKey }))?.result, first);
  assert.equal(executions, 1); assert.equal(f.provider.records().requests.length, 1); assert.equal(f.provider.records().effects.length, 1);
  assert.equal(f.observer.query("SELECT * FROM action_observations WHERE action_id=? AND source='operator'", [action.id]).length, 1);
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: action.id, attemptID: action.latestAttempt?.id, requestKey: request.requestKey, provider: f.provider.records() }));
});

test("T20 legacy child cancellation keeps its size rejection and guards the original reason", { timeout: 15000 }, async t => {
  const f = await fixture(t); const worker = await f.session("worker-token"), client = await f.session("alice-token");
  let release!: () => void, childEntered = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "child", kind: "agent", target: { id: "test.child", version: "1" }, input: null, config: null }], wait: { all: ["child"] } }; } });
  node.registerAgent({ ref: { id: "test.child", version: "1" }, validateInput() {}, validateOutput() {}, async advance() { childEntered = true; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "ok" }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "oversize-cancel-run", agent: agentRef, input: null, config: null });
  const row = await eventually(() => f.observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [run.runID])[0] || false, "parent action");
  const action = JSON.parse(row.snapshot_json as string); await eventually(() => childEntered, "child driver entered");
  const request = { requestKey: "oversize-cancel", runID: action.remoteRunID as string, reason: "界".repeat(1000) };
  try {
    const legacyCancel = async (params: typeof request) => {
      const response = await fetch(`${f.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
        body: JSON.stringify({ protocolVersion: "harness/1", requestID: "legacy-cancel", binding: client.binding, method: "client.requestCancel", params }) });
      return response.json() as Promise<{ ok: boolean; result: { cancellation: { reason: string | null } }; error: { code: string; disposition: string } }>;
    };
    const failure = await legacyCancel(request);
    assert.equal(failure.ok, false); assert.equal(failure.error.code, "LIMIT_EXCEEDED"); assert.equal(failure.error.disposition, "rejected");
    assert.equal(await client.client.getCommand({ requestKey: request.requestKey }), null);
    assert.equal((await client.client.getRun({ runID: action.remoteRunID })).cancelRequested, false);
    let changed = false, guardConflicts = 0;
    const originalCommit = SQLiteStore.prototype.commit;
    t.mock.method(SQLiteStore.prototype, "commit", function (this: SQLiteStore, batch: CommitBatch) {
      if (!changed && batch.kind === "cancel.request" && batch.subjectID === action.remoteRunID) {
        changed = true;
        const current = this.query("SELECT revision,snapshot_json FROM actions WHERE id=?", [action.id])[0]!;
        const revised = JSON.parse(current.snapshot_json as string); revised.revision++;
        originalCommit.call(this, { operationID: `test-parent-change:${action.id}`, kind: "test.parent-change", subjectID: action.id,
          request: null, evidence: null, result: null, writes: [{ sql: "UPDATE actions SET revision=?,snapshot_json=? WHERE id=? AND revision=? AND snapshot_json=?",
            params: [revised.revision, { json: revised }, action.id, current.revision as number, current.snapshot_json as string], expectChanges: 1 }] });
      }
      try { return originalCommit.call(this, batch); }
      catch (error) { if (batch.kind === "cancel.request" && (error as { info?: { code?: string } }).info?.code === "REVISION_CONFLICT") guardConflicts++; throw error; }
    });
    const accepted = await legacyCancel({ requestKey: "small-cancel", runID: action.remoteRunID, reason: "first" });
    assert.equal(accepted.ok, true); assert.equal(accepted.result.cancellation.reason, "first");
    assert(changed); assert.equal(guardConflicts, 1);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM history WHERE type='cancel.request' AND subject_id=?", [action.remoteRunID])[0]!.n, 1);
    const repeated = await client.client.requestCancel({ ...request, requestKey: "later-large-reason" });
    assert.equal(repeated.cancellation?.reason, "first");
    assert.equal((await client.client.getCommand({ requestKey: "later-large-reason" }))?.status, "applied");
  } finally { release(); }
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: action.id, childRunID: action.remoteRunID, requestKey: request.requestKey }));
});

test("T20 negotiated child cancellation preserves the complete parent observation", { timeout: 15000 }, async t => {
  const f = await fixture(t), worker = await f.session("worker-token"), client = await f.session("alice-token");
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "child", kind: "agent", target: { id: "test.child", version: "1" }, input: null, config: null }], wait: { all: ["child"] } }; } });
  node.registerAgent({ ref: { id: "test.child", version: "1" }, validateInput() {}, validateOutput() {}, async advance() { entered = true; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" }; } });
  await node.start();
  const run = await client.client.submit({ requestKey: "fragmented-child-cancel-run", agent: agentRef, input: null, config: null });
  const row = await eventually(() => f.observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [run.runID])[0] || false, "original parent Action");
  const action = JSON.parse(row.snapshot_json as string); await eventually(() => entered, "original child Driver");
  const request = { requestKey: "fragmented-child-cancel", runID: action.remoteRunID as string, reason: "界".repeat(1000) };
  const accepted = await client.client.requestCancel(request); assert.equal(accepted.cancellation?.reason, request.reason);
  assert.deepEqual(await client.client.requestCancel(request), accepted);
  release();
  await eventually(() => { const current = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]; return current && JSON.parse(current.snapshot_json as string).latestObservation || false; }, "remote cancellation observation");
  const parent = await client.client.getAction({ actionID: action.id });
  assert.equal(parent.id, action.id); assert.equal(parent.remoteRunID, action.remoteRunID);
  assert.equal(parent.outcome?.kind, "cancelled"); assert.equal(parent.outcome.reason, request.reason);
  assert.equal(parent.latestObservation?.source, "remote"); assert.equal(parent.latestObservation.result?.kind, "cancelled");
  assert.equal(parent.latestObservation.result.reason, request.reason);
  assert.equal((await client.client.getCommand({ requestKey: request.requestKey }))?.status, "applied");
  assert.equal(f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=? AND source='remote'", [action.id])[0]!.n, 1);
});
