import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeRPC, nodesFixture, rejects } from "./fixtures/node.js";

for (const boundary of ["before", "after", "active", "mismatch", "before-mismatch", "no-witness"] as const) test(`T16 live Core unknown resolves or freezes on ${boundary}`, { timeout: 20_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const dir = mkdtempSync(join(tmpdir(), "t16-live-provider-"));
  const provider = new ExternalEffectStore(join(dir, "effect.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(dir, { recursive: true, force: true }); });
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec, query = SQLiteStore.prototype.query;
  let armed = false, rollback = false, injected = false, operationID = "", oldDB: DatabaseSync | undefined, drivers = 0;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (!injected && batch.kind === "core.start" && !(batch.request as { controlCancellation?: boolean }).controlCancellation) {
      operationID = batch.operationID; armed = true;
    }
    try { return commit.call(this, batch); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) {
      armed = false; injected = true; oldDB = this;
      if (boundary === "after" || boundary === "mismatch") exec.call(this, sql);
      if (boundary === "active") rollback = true;
      throw new Error(`injected ${boundary} at original COMMIT`);
    }
    if (sql === "ROLLBACK" && rollback) { rollback = false; throw new Error("injected rollback failure"); }
    return exec.call(this, sql);
  });
  if (boundary === "mismatch" || boundary === "before-mismatch") t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
    const rows = query.call(this, sql, params);
    if (injected && boundary === "mismatch" && sql === "SELECT state,assignment_json,grant_json FROM start_jobs WHERE id=?") return rows.map(row => ({ ...row, grant_json: "null" }));
    if (injected && boundary === "before-mismatch" && sql === "SELECT * FROM start_jobs WHERE id=?") return rows.map(row => ({ ...row, assignment_epoch: Number(row.assignment_epoch) + 1 }));
    return rows;
  });
  if (boundary === "no-witness") t.mock.method(SQLiteStore.prototype, "armRecoveryWitness", () => { throw new Error("injected witness failure"); });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    drivers++;
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "done", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "value", config: null }], wait: { all: ["effect"] } };
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  await node.start();
  const oldEpoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  const receipt = await client.client.submit({ requestKey: `live-${boundary}`, agent: agentRef, input: null, config: null });
  await eventually(() => injected && f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === oldEpoch + 1, "new authority after original COMMIT uncertainty");
  assert.ok(operationID); assert.ok(oldDB);
  assert.throws(() => oldDB!.prepare("SELECT 1").get(), "old connection cannot issue late work");
  if (boundary === "mismatch" || boundary === "before-mismatch" || boundary === "no-witness") {
    await new Promise<void>(resolve => setTimeout(resolve, 100));
    assert.equal(drivers, 0); assert.equal(provider.records().requests.length, 0);
    assert.equal(f.observer.query("SELECT id FROM history WHERE operation_id=?", [operationID]).length, boundary === "mismatch" ? 1 : 0);
    await assert.rejects(client.client.getRun({ runID: receipt.runID }));
  } else {
    const done = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "Run resumes after authoritative original-operation decision");
    assert.deepEqual(done.outcome, { kind: "succeeded", value: "done" });
    assert.equal(f.observer.query("SELECT id FROM history WHERE operation_id=?", [operationID]).length, boundary === "after" ? 1 : 0);
    assert.equal(provider.records().requests.length, 1);
  }
});

test("T16 reopening preserves another live Core without a new migration and fences its old grant", { timeout: 20_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20_000, assignmentTTLms: 5_000 });
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false, heldCalls = 0, heldRunID = "", holdRebind = true, rebindAttempts = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (holdRebind && batch.kind === "run.rebind_after_reopen" && batch.subjectID === heldRunID) {
      rebindAttempts++; throw new Error("hold old job before rebind");
    }
    const input = (batch.request as { input?: { run?: { input?: unknown } } }).input;
    if (!injected && batch.kind === "core.start" && input?.run?.input === "trigger") armed = true;
    try { return commit.call(this, batch); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; exec.call(this, sql); throw new Error("lost acknowledgement"); }
    return exec.call(this, sql);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 3, actions: 1 } });
  const agent = { ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input: import("@dreamweaver_ai/agent/harness").AdvanceInput) {
    if (input.run.input === "held") { heldCalls++; await gate; }
    return { kind: "complete" as const, outcome: { kind: "succeeded" as const, value: input.run.input }, remainingActions: "cancel" as const };
  } };
  node.registerAgent(agent);
  try {
    await node.start();
    const held = await client.client.submit({ requestKey: "live-held", agent: agentRef, input: "held", config: null });
    heldRunID = held.runID;
    await eventually(() => heldCalls === 1, "other Driver in flight");
    const frame = f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [held.runID])[0]!;
    const assignmentRow = f.observer.query("SELECT assignment_json FROM driver_jobs WHERE id=?", [frame.id as string])[0]!;
    const assignment = JSON.parse(assignmentRow.assignment_json as string);
    const oldCore = f.observer.query("SELECT core_json FROM runs WHERE id=?", [held.runID])[0]!.core_json;
    const secondWorker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const secondNode = secondWorker.createNode({ nodeID: "node-b", concurrency: { runs: 2, actions: 1 } });
    secondNode.registerAgent(agent); await secondNode.start();
    const trigger = await client.client.submit({ requestKey: "live-trigger", agent: agentRef, input: "trigger", config: null });
    await eventually(() => injected && rebindAttempts > 0, "other active frame held before rebind");
    const binding = { domainID: f.observer.domainID, principalID: "worker" };
    const identity = { nodeID: assignment.nodeID, incarnation: assignment.incarnation, grant: assignment.lease };
    assert.notEqual(f.observer.query("SELECT coordinator_epoch FROM driver_jobs WHERE id=?", [frame.id as string])[0]!.coordinator_epoch, f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch);
    await assert.rejects(nodeRPC(f.endpoint, binding, "verifyLease", identity), rejects("EXECUTION_FENCED"));
    await assert.rejects(nodeRPC(f.endpoint, binding, "agentExecution", identity), rejects("EXECUTION_FENCED"));
    await assert.rejects(nodeRPC(f.endpoint, binding, "renewLease", { ...identity, renewRequestID: "late-renew" }), rejects("EXECUTION_FENCED"));
    await assert.rejects(nodeRPC(f.endpoint, binding, "report", { nodeID: assignment.nodeID, incarnation: assignment.incarnation, assignment, grant: assignment.lease,
      conclusion: { ok: true, decision: { kind: "complete", outcome: { kind: "succeeded", value: "stale" }, remainingActions: "cancel" } } }), rejects("EXECUTION_FENCED"));
    holdRebind = false;
    await eventually(() => f.observer.query("SELECT id FROM history WHERE type='run.rebind_after_reopen' AND subject_id=?", [held.runID]).length > 0, "other active frame rebind");
    assert.equal(f.observer.query("SELECT core_json FROM runs WHERE id=?", [held.runID])[0]!.core_json, oldCore);
    assert.equal(f.observer.query("SELECT id FROM history WHERE subject_id=? AND type IN ('core.recovery_suspend','core.recovery_resume')", [held.runID]).length, 0);
    release();
    const finished = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [trigger.runID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome ? run : false; }, "triggering Run completes");
    assert.equal(finished.outcome.kind, "succeeded");
    const heldDone = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [held.runID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome ? run : false; }, "held frame completes with new qualification");
    assert.equal(heldDone.frameCount, 1); assert.deepEqual(f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [held.runID]), [frame]);
  } finally { release(); }
});

for (const kind of ["core.suspend", "core.resume", "core.complete"] as const) for (const boundary of ["before", "after"] as const) test(`T16 resolves live ${kind} ${boundary} COMMIT using original evidence`, { timeout: 20_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const dir = mkdtempSync(join(tmpdir(), "t16-live-effects-"));
  const provider = new ExternalEffectStore(join(dir, "db.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(dir, { recursive: true, force: true }); });
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false, operationID = "";
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (!injected && batch.kind === kind) { operationID = batch.operationID; armed = true; }
    try { return commit.call(this, batch); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; if (boundary === "after") exec.call(this, sql); throw new Error(`injected ${boundary} COMMIT`); }
    return exec.call(this, sql);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "done", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["effect"] } };
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: `live-${kind}-${boundary}`, agent: agentRef, input: null, config: null });
  const run = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, `${kind} resolved and Run completed`);
  assert.equal(injected, true); assert.equal(run.outcome.kind, "succeeded");
  assert.equal(f.observer.query("SELECT id FROM history WHERE operation_id=?", [operationID]).length, boundary === "after" ? 1 : 0);
  assert.equal(f.observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID]).length, 1);
  assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
});
