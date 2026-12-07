import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const kind of ["cancel.control_arm", "cancel.control_intent"] as const) {
  for (const state of ["initial", "active"] as const) {
    for (const boundary of ["before", "after", "missing-proof", "wrong-proof", "before-state-mismatch"] as const) {
      test(`T16 live ${kind} ${boundary} COMMIT in ${state} Run`, { timeout: 15_000 }, async t => {
        const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
        const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
        const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
        const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
        const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
        let drivers = 0, heldStarts = 0, release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() {
          drivers++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" };
        } });
        const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec, getCommit = SQLiteStore.prototype.getCommit, query = SQLiteStore.prototype.query;
        const committed = boundary !== "before" && boundary !== "before-state-mismatch";
        let armed = false, injected = false, operationID = "", oldDB: DatabaseSync | undefined, evidenceChecks = 0;
        t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
          if (state === "initial" && batch.kind === "run.start_ready") { heldStarts++; throw harnessError("REVISION_CONFLICT", "hold business start"); }
          if (!injected && batch.kind === kind) { armed = true; operationID = batch.operationID; }
          try { return commit.call(this, batch); } finally { armed = false; }
        });
        t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
          if (sql === "COMMIT" && armed) {
            armed = false; injected = true; oldDB = this;
            if (committed) exec.call(this, sql);
            throw new Error(`injected control ${boundary} COMMIT`);
          }
          return exec.call(this, sql);
        });
        t.mock.method(SQLiteStore.prototype, "getCommit", function(this: SQLiteStore, id: string) {
          const proof = getCommit.call(this, id);
          if (!injected || id !== operationID) return proof;
          evidenceChecks++;
          if (boundary === "missing-proof") return null;
          if (boundary === "wrong-proof" && proof) return { ...proof, evidence: { forged: true } };
          return proof;
        });
        if (boundary === "before-state-mismatch") t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
          const rows = query.call(this, sql, params);
          return injected && this.requiresRecovery && sql === "SELECT * FROM work_items WHERE id=? AND kind='run' AND subject_id=?"
            ? rows.map(row => ({ ...row, available_at: Number(row.available_at) + 1 })) : rows;
        });
        try {
          await node.start();
          const run = await client.client.submit({ requestKey: `control-submit-${kind}-${state}-${boundary}`, agent: agentRef, input: null, config: null });
          await eventually(() => state === "initial" ? heldStarts > 0 : drivers === 1, "Run reaches original control state");
          const frames = f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=? ORDER BY number", [run.runID]);
          const originalCoreJSON = f.observer.query("SELECT core_json FROM runs WHERE id=?", [run.runID])[0]!.core_json;
          const originalCoreState = originalCoreJSON === null ? null : JSON.parse(originalCoreJSON as string).state;
          const epoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
          await client.client.requestCancel({ requestKey: `control-cancel-${kind}-${state}-${boundary}`, runID: run.runID, reason: "stop" });
          await eventually(() => injected && f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === epoch + 1, "old connection closes and new authority opens");
          assert.throws(() => oldDB!.prepare("SELECT 1").get());
          await eventually(() => evidenceChecks > 0, "original operation receipt is checked");
          if (boundary === "after" || boundary === "before") {
            const completed = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "committed control operation recovers cancellation");
            assert.deepEqual(completed.outcome, { kind: "cancelled", reason: "stop" });
            assert.equal(completed.frameCount, state === "initial" ? 0 : 1);
            assert.deepEqual((await client.client.getRun({ runID: run.runID })).outcome, completed.outcome);
          } else {
            await new Promise<void>(resolve => setTimeout(resolve, 35));
            await assert.rejects(client.client.getRun({ runID: run.runID }), (error: any) => error.info?.disposition === "uncertain");
            assert.equal(JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0]!.snapshot_json as string).outcome, null);
          }
          assert.equal(f.observer.query("SELECT operation_id FROM history WHERE operation_id=?", [operationID]).length, committed ? 1 : 0);
          assert.deepEqual(f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=? ORDER BY number", [run.runID]), frames);
          assert.equal(drivers, state === "initial" ? 0 : 1);
          const final = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0]!.snapshot_json as string);
          t.diagnostic(JSON.stringify({ kind, state, boundary, runID: run.runID, operationID, originalEpoch: epoch,
            recoveredEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch,
            frameIDs: frames.map(frame => frame.id), originalCoreState, outcome: final.outcome, frozen: boundary !== "after" && boundary !== "before" }));
        } finally { release(); }
      });
    }
  }
}

for (const kind of ["cancel.control_arm", "cancel.control_intent"] as const) test(`T16 ${kind} recovery never releases another live Core unknown`, { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 2, actions: 1 } });
  let release!: () => void, drivers = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() {
    drivers++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" };
  } });
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false, fakeUnknown = false, operationID = "";
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    const semantic = batch.request as { input?: { run?: { input?: string } } };
    if (!fakeUnknown && batch.kind === "core.start" && semantic.input?.run?.input === "unresolved") {
      fakeUnknown = true; throw harnessError("INTERNAL_ERROR", "original Core proposal remains unknown", null, "uncertain");
    }
    if (!injected && batch.kind === kind) { armed = true; operationID = batch.operationID; }
    try { return commit.call(this, batch); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; exec.call(this, sql); throw new Error("committed control response lost"); }
    return exec.call(this, sql);
  });
  try {
    await node.start();
    const a = await client.client.submit({ requestKey: `control-isolated-A-${kind}`, agent: agentRef, input: "unresolved", config: null });
    await eventually(() => fakeUnknown, "first live Core proposal is unknown");
    const b = await client.client.submit({ requestKey: `control-isolated-B-${kind}`, agent: agentRef, input: "active", config: null });
    await eventually(() => drivers === 1, "independent Run has an active frame");
    const epoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch;
    const originalCoreState = JSON.parse(f.observer.query("SELECT core_json FROM runs WHERE id=?", [b.runID])[0]!.core_json as string).state;
    const frameIDs = f.observer.query("SELECT id FROM frames WHERE run_id=? ORDER BY number", [b.runID]).map(frame => frame.id);
    await client.client.requestCancel({ requestKey: `control-isolated-cancel-${kind}`, runID: b.runID, reason: "stop" });
    await eventually(() => injected, "control operation committed with lost response");
    await new Promise<void>(resolve => setTimeout(resolve, 35));
    assert.equal(f.observer.getCommit(operationID)?.kind, kind);
    assert.equal(f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epoch);
    await assert.rejects(client.client.getRun({ runID: b.runID }), (error: any) => error.info?.disposition === "uncertain");
    assert.equal(drivers, 1);
    t.diagnostic(JSON.stringify({ kind, state: "active", boundary: "after-with-other-live-unknown", runID: b.runID,
      unresolvedRunID: a.runID, operationID, originalEpoch: epoch,
      recoveredEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch,
      frameIDs, originalCoreState, outcome: null, frozen: true }));
  } finally { release(); }
});

for (const boundary of ["before", "after"] as const) test(`T16 control recovery reset ${boundary} COMMIT remains evidence bound`, { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let drivers = 0, heldStarts = 0;
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    drivers++; return { kind: "complete", outcome: { kind: "succeeded", value: "unexpected" }, remainingActions: "cancel" };
  } });
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  const operations: { operationID: string; kind: string }[] = [];
  let armed = false;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind === "run.start_ready") { heldStarts++; throw harnessError("REVISION_CONFLICT", "hold business start"); }
    if (operations.length === 0 && batch.kind === "cancel.control_arm" || operations.length === 1 && batch.kind === "cancel.control_recovered_committed") {
      operations.push({ operationID: batch.operationID, kind: batch.kind }); armed = true;
    }
    try { return commit.call(this, batch); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; if (operations.length === 1 || boundary === "after") exec.call(this, sql); throw new Error("control response lost twice"); }
    return exec.call(this, sql);
  });
  await node.start();
  const run = await client.client.submit({ requestKey: "control-reset-submit", agent: agentRef, input: null, config: null });
  await eventually(() => heldStarts > 0, "business start held");
  const epoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  await client.client.requestCancel({ requestKey: "control-reset-cancel", runID: run.runID, reason: "stop" });
  await eventually(() => operations.length === 2 && f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === epoch + 2, "both old control connections close");
  assert.equal(operations.length, 2);
  assert.equal(f.observer.getCommit(operations[0]!.operationID)?.kind, "cancel.control_arm");
  assert.equal(f.observer.getCommit(operations[1]!.operationID)?.kind ?? null, boundary === "before" ? null : "cancel.control_recovered_committed");
  assert.equal(f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epoch + 2);
  const completed = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "control recovery also recovers its own uncommitted reset");
  assert.deepEqual(completed.outcome, { kind: "cancelled", reason: "stop" }); assert.equal(completed.frameCount, 0);
  assert.deepEqual((await client.client.getRun({ runID: run.runID })).outcome, completed.outcome);
  assert.equal(drivers, 0);
  const final = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0]!.snapshot_json as string);
  t.diagnostic(JSON.stringify({ kind: "cancel.control_recovered_committed", state: "initial", boundary, runID: run.runID,
    operationID: operations[1]!.operationID, originalOperationID: operations[0]!.operationID, originalEpoch: epoch,
    recoveredEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch,
    frameIDs: f.observer.query("SELECT id FROM frames WHERE run_id=? ORDER BY number", [run.runID]).map(frame => frame.id),
    originalCoreState: null, outcome: final.outcome, frozen: false }));
});
