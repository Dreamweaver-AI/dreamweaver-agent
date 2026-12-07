import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T16 host inspection reports ready, superseded and closed authority without exposing requests", async t => {
  const f = await nodesFixture(t);
  const ready = f.inspectRecovery();
  assert.equal(ready.scope, "none"); assert.equal(ready.storage.authority, "current");
  assert.equal(ready.storage.pendingOperation, null);
  const old = await f.takeover();
  assert.equal(old.inspectRecovery().storage.authority, "superseded");
  assert.equal(old.inspectRecovery().nextStep, "use-current-coordinator");
  await old.close();
  assert.equal(old.inspectRecovery().storage.authority, "closed");
  assert.equal(f.inspectRecovery().scope, "none");
});

for (const failure of ["missing-witness", "active-transaction"] as const) test(`T16 host can locate ${failure} while business RPC stays gated`, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20_000, assignmentTTLms: 5_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getRunByRequestKey"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec, close = DatabaseSync.prototype.close;
  let armed = false, injected = false, operationID = "", originalDB: DatabaseSync | undefined, driverCalls = 0;
  t.mock.method(SQLiteStore.prototype, "armRecoveryWitness", () => { throw new Error("witness unavailable"); });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (!injected && batch.kind === "core.start") { armed = true; operationID = batch.operationID; }
    try { return commit.call(this, batch); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (armed && sql === "COMMIT") { armed = false; injected = true; originalDB = this; throw new Error("before COMMIT"); }
    if (this === originalDB && failure === "active-transaction" && sql === "ROLLBACK") throw new Error("rollback unavailable");
    return exec.call(this, sql);
  });
  const closeMock = t.mock.method(DatabaseSync.prototype, "close", function(this: DatabaseSync) {
    if (this === originalDB && failure === "active-transaction") throw new Error("close unavailable");
    return close.call(this);
  });
  t.after(() => closeMock.mock.restore());
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    driverCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: "unexpected" }, remainingActions: "cancel" };
  } });
  await node.start();
  const run = await client.client.submit({ requestKey: failure, agent: agentRef, input: "private-diagnostic-canary", config: null });
  await eventually(() => injected && f.inspectRecovery().execution.unknownOperations.length === 1, "host sees sealed Core operation");
  const diagnostic = f.inspectRecovery();
  assert.equal(diagnostic.scope, "coordinator"); assert.equal(diagnostic.nextStep, "inspect-evidence");
  assert.equal(diagnostic.storage.frozen, true);
  assert.equal(diagnostic.execution.haltReason, "CORE_CONFIRMATION_UNKNOWN");
  assert.deepEqual(diagnostic.storage.pendingOperation, { operationID, kind: "core.start", subjectID: run.runID });
  assert.deepEqual(diagnostic.execution.unknownOperations, [{ runID: run.runID, operationID }]);
  assert.equal(diagnostic.storage.authority, failure === "active-transaction" ? "unavailable" : "current");
  assert.equal(JSON.stringify(diagnostic).includes("private-diagnostic-canary"), false);
  diagnostic.execution.unknownOperations.length = 0;
  assert.equal(f.inspectRecovery().execution.unknownOperations.length, 1);
  await assert.rejects(client.client.getRun({ runID: run.runID }), (error: any) => error.info?.disposition === "uncertain");
  await assert.rejects(connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.equal(driverCalls, 0);
  t.diagnostic(JSON.stringify(f.inspectRecovery()));
  closeMock.mock.restore();
  await f.restart();
  const recoveredWorker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const recoveredClient = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const recoveredNode = recoveredWorker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  recoveredNode.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    driverCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: "recovered" }, remainingActions: "cancel" };
  } });
  f.clock.advance(6_000);
  await recoveredNode.start();
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0]; return !!(row && JSON.parse(row.snapshot_json as string).outcome); }, "controlled restart recovers original Run");
  const completed = await recoveredClient.client.getRun({ runID: run.runID });
  assert.deepEqual(completed.outcome, { kind: "succeeded", value: "recovered" });
  assert.equal(completed.frameCount, 1); assert.equal(driverCalls, 1);
  assert.equal((await recoveredClient.client.getRunByRequestKey({ requestKey: failure }))?.id, run.runID);
  assert.equal(f.inspectRecovery().scope, "none");
});
