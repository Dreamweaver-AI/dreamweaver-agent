import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const boundary of ["before", "after"] as const) test(`T16 non-Core cancel ${boundary} COMMIT keeps original operation identity`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let release!: () => void, entered = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() { entered++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "old" }, remainingActions: "cancel" }; } });
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec, getCommit = SQLiteStore.prototype.getCommit;
  let armed = false, injected = false, operationID = "", evidenceChecks = 0, originalConnection: DatabaseSync | undefined;
  t.mock.method(SQLiteStore.prototype, "getCommit", function(this: SQLiteStore, id: string) {
    if (injected && id === operationID) evidenceChecks++;
    return getCommit.call(this, id);
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (!injected && input.kind === "cancel.request") { armed = true; operationID = input.operationID; }
    try { return commit.call(this, input); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; originalConnection = this; if (boundary === "after") exec.call(this, sql); throw new Error(`injected ${boundary} cancel COMMIT`); }
    return exec.call(this, sql);
  });
  try {
    await node.start(); const run = await client.client.submit({ requestKey: `noncore-submit-${boundary}`, agent: agentRef, input: null, config: null });
    await eventually(() => entered === 1, "Driver is held before cancellation");
    const oldEpoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    const request = { requestKey: `noncore-cancel-${boundary}`, runID: run.runID, reason: "stop" };
    await assert.rejects(client.client.requestCancel(request), (error: any) => error.info?.disposition === "uncertain");
    await eventually(() => injected && f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === oldEpoch + 1, "new authority after non-Core unknown");
    assert.ok(operationID); assert.throws(() => originalConnection!.prepare("SELECT 1").get());
    const history = f.observer.query("SELECT operation_id FROM history WHERE type='cancel.request' AND subject_id=?", [run.runID]);
    if (boundary === "after") {
      const command = await client.client.getCommand({ requestKey: request.requestKey });
      assert.equal(command?.status, "applied"); assert.deepEqual(await client.client.requestCancel(request), command!.result);
      assert.equal(history.length, 1); assert.equal(history[0]!.operation_id, operationID);
    } else {
      await eventually(() => evidenceChecks === 1, "original absent receipt checked once");
      await new Promise<void>(resolve => setTimeout(resolve, 30));
      assert.equal(evidenceChecks, 1, "absent evidence must not be queried on every poll");
      assert.equal(await client.client.getCommand({ requestKey: request.requestKey }), null);
      assert.equal(history.length, 0);
      assert.equal(f.observer.query("SELECT * FROM commands WHERE principal_id='alice' AND request_key=?", [request.requestKey]).length, 0);
      const view = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0]!.snapshot_json as string);
      assert.equal(view.cancelRequested, false); assert.equal(view.outcome, null);
      const reconnected = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
      assert.equal((await reconnected.client.getRun({ runID: run.runID })).id, run.runID);
      assert.equal((await reconnected.client.requestCancel(request)).cancelRequested, true);
      const command = await reconnected.client.getCommand({ requestKey: request.requestKey });
      assert.equal(command?.status, "applied");
      assert.deepEqual(await reconnected.client.requestCancel(request), command!.result);
      const reapplied = f.observer.query("SELECT operation_id FROM history WHERE type='cancel.request' AND subject_id=?", [run.runID]);
      assert.equal(reapplied.length, 1); assert.equal(reapplied[0]!.operation_id, operationID);
    }
    t.diagnostic(`non-Core unknown: ${JSON.stringify({ boundary, runID: run.runID, requestKey: request.requestKey, originalOperationID: operationID, oldEpoch, recoveredEpoch: oldEpoch + 1, historyRecords: f.observer.query("SELECT operation_id FROM history WHERE type='cancel.request' AND subject_id=?", [run.runID]).length })}`);
  } finally { release(); }
});

for (const isolated of ["cold-evidence", "live-core-unknown"] as const) test(`T16 non-Core recovery respects ${isolated} isolation`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  let release!: () => void, enteredA = 0, enteredB = 0, missingEvidence = 0, fakeUnknown = false, targetA = "";
  const gate = new Promise<void>(resolve => { release = resolve; });
  const driver = { ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input: import("@dreamweaver_ai/agent/harness").AdvanceInput) {
    if (input.run.input === "A") enteredA++; else enteredB++;
    await gate; return { kind: "complete" as const, outcome: { kind: "succeeded" as const, value: "late" }, remainingActions: "cancel" as const };
  } };
  const oldNode = worker.createNode({ nodeID: "node-a", concurrency: { runs: 2, actions: 1 } }); oldNode.registerAgent(driver);
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec, query = SQLiteStore.prototype.query;
  let armed = false, injected = false, originalID = "";
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    const semantic = input.request as { input?: { run?: { input?: string } } };
    if (isolated === "live-core-unknown" && !fakeUnknown && input.kind === "core.start" && semantic.input?.run?.input === "A") {
      fakeUnknown = true; throw harnessError("INTERNAL_ERROR", "injected unresolved live Core", null, "uncertain");
    }
    if (!injected && input.kind === "cancel.request") { armed = true; originalID = input.operationID; }
    try { return commit.call(this, input); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; exec.call(this, sql); throw new Error("lost committed cancellation response"); }
    return exec.call(this, sql);
  });
  t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
    if (isolated === "cold-evidence" && targetA && params[0] === targetA && sql.startsWith("SELECT * FROM history WHERE subject_id=? AND type IN ('core.start'")) { missingEvidence++; return []; }
    return query.call(this, sql, params);
  });
  try {
    await oldNode.start(); const a = await client.client.submit({ requestKey: `isolated-A-${isolated}`, agent: agentRef, input: "A", config: null });
    let activeClient = client;
    if (isolated === "cold-evidence") {
      await eventually(() => enteredA === 1, "A has active Core"); targetA = a.runID;
      await f.restart();
      await eventually(() => missingEvidence > 0, "A is isolated for missing cold evidence");
      activeClient = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
      const replacementSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
      const node = replacementSession.createNode({ nodeID: "node-b", concurrency: { runs: 2, actions: 1 } }); node.registerAgent(driver); await node.start();
    } else await eventually(() => fakeUnknown, "A holds unknown live Core proposal");
    const b = await activeClient.client.submit({ requestKey: `isolated-B-${isolated}`, agent: agentRef, input: "B", config: null });
    await eventually(() => enteredB === 1, "B has an independent active Core");
    const oldEpoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    const request = { requestKey: `noncore-B-${isolated}`, runID: b.runID, reason: "stop" };
    await assert.rejects(activeClient.client.requestCancel(request), (error: any) => error.info?.disposition === "uncertain");
    assert.equal(injected, true); assert.ok(originalID);
    if (isolated === "cold-evidence") {
      await eventually(() => f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === oldEpoch + 1, "unrelated committed operation recovers");
      const command = await activeClient.client.getCommand({ requestKey: request.requestKey });
      assert.equal(command?.status, "applied"); assert.deepEqual(await activeClient.client.requestCancel(request), command!.result);
      assert.equal(f.observer.query("SELECT type FROM history WHERE operation_id=?", [originalID])[0]!.type, "cancel.request");
      assert.equal(f.observer.query("SELECT id FROM history WHERE subject_id=? AND type='core.recovery_suspend'", [a.runID]).length, 0);
    } else {
      await new Promise<void>(resolve => setTimeout(resolve, 30));
      assert.equal(f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, oldEpoch);
      await assert.rejects(activeClient.client.getCommand({ requestKey: request.requestKey }));
      assert.equal(f.observer.query("SELECT type FROM history WHERE operation_id=?", [originalID])[0]!.type, "cancel.request");
    }
    t.diagnostic(`isolated non-Core recovery: ${JSON.stringify({ isolated, runA: a.runID, runB: b.runID, originalOperationID: originalID, oldEpoch, finalEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch })}`);
  } finally { release(); }
});
