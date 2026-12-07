import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

const uncertain = (error: unknown) => (error as { info?: { disposition?: string } }).info?.disposition === "uncertain";
const settlePoll = () => new Promise<void>(resolve => setTimeout(resolve, 25));

async function activeRun(t: TestContext, key: string) {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000, pollMs: 5 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let release!: () => void, drivers = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() {
    drivers++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" };
  } });
  await node.start();
  const run = await client.client.submit({ requestKey: `fencing-submit-${key}`, agent: agentRef, input: null, config: null });
  await eventually(() => drivers === 1, "original Driver is held");
  return { f, client, run, release, get drivers() { return drivers; } };
}

function faultCancel(t: TestContext, boundary: "before" | "after", rollbackFails = false) {
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let armed = false, rollbackArmed = false, injected = false, operationID = "", oldDB: DatabaseSync | undefined, store: SQLiteStore | undefined;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (!injected && batch.kind === "cancel.request") { armed = true; operationID = batch.operationID; store = this; }
    try { return commit.call(this, batch); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) {
      armed = false; injected = true; oldDB = this; rollbackArmed = rollbackFails;
      if (boundary === "after") exec.call(this, sql);
      throw new Error(`injected ${boundary} cancel COMMIT`);
    }
    if (sql === "ROLLBACK" && rollbackArmed) { rollbackArmed = false; throw new Error("injected active rollback failure"); }
    return exec.call(this, sql);
  });
  return { get injected() { return injected; }, get operationID() { return operationID; }, get oldDB() { return oldDB; }, get store() { return store; } };
}

test("T16 non-Core active rollback is closed before original receipt lookup and unfreeze", { timeout: 20_000 }, async t => {
  const h = await activeRun(t, "active-rollback"), fault = faultCancel(t, "before", true);
  const recover = SQLiteStore.prototype.recoverAuthority, getCommit = SQLiteStore.prototype.getCommit;
  let sawActive = false, guardedOldRead = false, recoveredLookup = false;
  t.mock.method(SQLiteStore.prototype, "recoverAuthority", function(this: SQLiteStore) {
    if (this === fault.store && !sawActive) {
      sawActive = fault.oldDB!.isTransaction;
      assert.throws(() => getCommit.call(this, fault.operationID), uncertain);
      guardedOldRead = true;
    }
    return recover.call(this);
  });
  t.mock.method(SQLiteStore.prototype, "getCommit", function(this: SQLiteStore, operationID: string) {
    if (this === fault.store && operationID === fault.operationID) {
      assert.throws(() => fault.oldDB!.prepare("SELECT 1").get());
      recoveredLookup = true;
    }
    return getCommit.call(this, operationID);
  });
  try {
    const epoch = h.f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    const frames = h.f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [h.run.runID]);
    const request = { requestKey: "fencing-active-rollback", runID: h.run.runID, reason: "stop" };
    await assert.rejects(h.client.client.requestCancel(request), uncertain);
    await eventually(() => recoveredLookup && fault.store?.requiresRecovery === false, "active transaction closes before recovery reads");
    assert.equal(sawActive, true); assert.equal(guardedOldRead, true);
    assert.equal(await h.client.client.getCommand({ requestKey: request.requestKey }), null);
    assert.equal((await h.client.client.requestCancel(request)).cancelRequested, true);
    const history = h.f.observer.query("SELECT operation_id FROM history WHERE type='cancel.request' AND subject_id=?", [h.run.runID]);
    assert.deepEqual(history.map(row => row.operation_id), [fault.operationID]);
    assert.deepEqual(h.f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [h.run.runID]), frames);
    assert.equal(h.drivers, 1);
    t.diagnostic(JSON.stringify({ boundary: "active-rollback", runID: h.run.runID, operationID: fault.operationID, oldEpoch: epoch,
      recoveredEpoch: fault.store!.coordinatorEpoch, frameIDs: frames.map(frame => frame.id), sawActive, guardedOldRead, recoveredLookup, frozen: false }));
  } finally { h.release(); }
});

test("T16 non-Core close acknowledgement loss never reads absence or unfreezes", { timeout: 20_000 }, async t => {
  const h = await activeRun(t, "close-unknown"), fault = faultCancel(t, "before");
  const close = DatabaseSync.prototype.close, getCommit = SQLiteStore.prototype.getCommit;
  let physicallyClosed = false, allowTeardown = false, lookups = 0;
  t.mock.method(DatabaseSync.prototype, "close", function(this: DatabaseSync) {
    if (this !== fault.oldDB) return close.call(this);
    if (!physicallyClosed) { close.call(this); physicallyClosed = true; throw new Error("lost old close acknowledgement"); }
    // Teardown only: the underlying connection was already closed. Until the
    // assertions finish, every retry still reports an unknown close result.
    if (!allowTeardown) throw new Error("old close result remains unknown");
  });
  t.mock.method(SQLiteStore.prototype, "getCommit", function(this: SQLiteStore, operationID: string) {
    if (this === fault.store && operationID === fault.operationID) lookups++;
    return getCommit.call(this, operationID);
  });
  try {
    const epoch = h.f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch;
    await assert.rejects(h.client.client.requestCancel({ requestKey: "fencing-close-unknown", runID: h.run.runID, reason: "stop" }), uncertain);
    await eventually(() => physicallyClosed, "physical close completed but acknowledgement was lost");
    await settlePoll();
    assert.equal(fault.store!.requiresRecovery, true); assert.equal(lookups, 0);
    assert.equal(h.f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epoch);
    await assert.rejects(h.client.client.getRun({ runID: h.run.runID }), uncertain);
    assert.throws(() => fault.store!.finishRecovery());
    t.diagnostic(JSON.stringify({ boundary: "close-unknown", runID: h.run.runID, operationID: fault.operationID,
      oldEpoch: epoch, recoveredEpoch: fault.store!.coordinatorEpoch, physicallyClosed, receiptLookups: lookups, frozen: true }));
  } finally { h.release(); allowTeardown = true; }
});

test("T16 non-Core takeover between reopen and unfreeze fences the old coordinator", { timeout: 20_000 }, async t => {
  const h = await activeRun(t, "takeover"), fault = faultCancel(t, "before");
  const finish = SQLiteStore.prototype.finishRecovery;
  let winner: SQLiteStore | undefined, finishAttempts = 0;
  t.mock.method(SQLiteStore.prototype, "finishRecovery", function(this: SQLiteStore) {
    if (this === fault.store) { finishAttempts++; winner ??= new SQLiteStore(h.f.databasePath, { clock: h.f.clock }); }
    return finish.call(this);
  });
  try {
    const epoch = h.f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    await assert.rejects(h.client.client.requestCancel({ requestKey: "fencing-takeover", runID: h.run.runID, reason: "stop" }), uncertain);
    await eventually(() => finishAttempts > 0, "a new coordinator takes authority before finishRecovery");
    assert.equal(winner!.coordinatorEpoch, epoch + 2); winner!.assertAuthority();
    assert.equal(fault.store!.requiresRecovery, true);
    await assert.rejects(h.client.client.getRun({ runID: h.run.runID }), uncertain);
    assert.throws(() => finish.call(fault.store!), (error: any) => error.info?.code === "EXECUTION_FENCED");
    assert.equal(h.f.observer.query("SELECT operation_id FROM history WHERE operation_id=?", [fault.operationID]).length, 0);
    t.diagnostic(JSON.stringify({ boundary: "takeover", runID: h.run.runID, operationID: fault.operationID,
      oldEpoch: epoch, recoveredEpoch: fault.store!.coordinatorEpoch, winnerEpoch: winner!.coordinatorEpoch, frozen: true }));
  } finally { h.release(); winner?.close(); }
});

for (const mismatch of ["kind", "request", "read-error"] as const) test(`T16 non-Core existing receipt ${mismatch} never becomes absence`, { timeout: 20_000 }, async t => {
  const h = await activeRun(t, `wrong-${mismatch}`), fault = faultCancel(t, "after");
  const getCommit = SQLiteStore.prototype.getCommit;
  let checked = false;
  t.mock.method(SQLiteStore.prototype, "getCommit", function(this: SQLiteStore, operationID: string) {
    const proof = getCommit.call(this, operationID);
    if (this !== fault.store || operationID !== fault.operationID || !proof) return proof;
    checked = true;
    if (mismatch === "read-error") throw harnessError("INTERNAL_ERROR", "original receipt read failed", null, "uncertain");
    if (mismatch === "request") {
      // Corrupt the real immutable receipt at the boundary after recovery's
      // first lookup. The complete fingerprint check must independently read
      // and reject the changed request, leaving the original work frozen.
      const db = new DatabaseSync(h.f.databasePath);
      try {
        db.exec("BEGIN IMMEDIATE; DROP TRIGGER history_no_update");
        db.prepare("UPDATE history SET request_json='null' WHERE operation_id=?").run(operationID);
        db.exec("CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END; COMMIT");
      } finally { db.close(); }
    }
    return mismatch === "kind" ? { ...proof, kind: "wrong.kind" } : proof;
  });
  try {
    const epoch = h.f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    await assert.rejects(h.client.client.requestCancel({ requestKey: `fencing-wrong-${mismatch}`, runID: h.run.runID, reason: "stop" }), uncertain);
    await eventually(() => checked, "existing receipt was examined"); await settlePoll();
    assert.equal(fault.store!.requiresRecovery, true);
    assert.equal(h.f.observer.getCommit(fault.operationID)?.kind, "cancel.request");
    await assert.rejects(h.client.client.getRun({ runID: h.run.runID }), uncertain);
    assert.equal(h.f.observer.query("SELECT operation_id FROM history WHERE type='core.complete' AND subject_id=?", [h.run.runID]).length, 0);
    t.diagnostic(JSON.stringify({ boundary: `wrong-${mismatch}`, runID: h.run.runID, operationID: fault.operationID,
      oldEpoch: epoch, recoveredEpoch: fault.store!.coordinatorEpoch, originalReceiptExists: true, frozen: true }));
  } finally { h.release(); }
});

test("T16 non-Core absent receipt never releases another live Core unknown", { timeout: 20_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000, pollMs: 5 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 2, actions: 1 } });
  let release!: () => void, drivers = 0, liveUnknown = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() {
    drivers++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" };
  } });
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    const request = batch.request as { input?: { run?: { input?: string } } };
    if (!liveUnknown && batch.kind === "core.start" && request.input?.run?.input === "unknown") {
      liveUnknown = true; throw harnessError("INTERNAL_ERROR", "original live Core proposal is unresolved", null, "uncertain");
    }
    return commit.call(this, batch);
  });
  try {
    await node.start();
    const a = await client.client.submit({ requestKey: "fencing-unknown-A", agent: agentRef, input: "unknown", config: null });
    await eventually(() => liveUnknown, "first Run holds a live Core unknown");
    const b = await client.client.submit({ requestKey: "fencing-unknown-B", agent: agentRef, input: "held", config: null });
    await eventually(() => drivers === 1, "other Run is active");
    const fault = faultCancel(t, "before");
    const epoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch;
    await assert.rejects(client.client.requestCancel({ requestKey: "fencing-unknown-cancel", runID: b.runID, reason: "stop" }), uncertain);
    await eventually(() => fault.injected, "non-Core transaction is uncertain"); await settlePoll();
    assert.equal(fault.store!.requiresRecovery, true);
    assert.equal(f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epoch);
    assert.equal(f.observer.getCommit(fault.operationID), null);
    await assert.rejects(client.client.getRun({ runID: b.runID }), uncertain);
    assert.equal(drivers, 1);
    t.diagnostic(JSON.stringify({ boundary: "other-live-Core-unknown", runID: b.runID, unresolvedRunID: a.runID,
      operationID: fault.operationID, oldEpoch: epoch, recoveredEpoch: fault.store!.coordinatorEpoch, frozen: true }));
  } finally { release(); }
});
