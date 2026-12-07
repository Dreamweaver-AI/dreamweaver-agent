import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { readTransitionRequest, readWaitWake, SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const loseConfirmation of [false, true]) test(`initial wait reuses an already completed large Fact / ${loseConfirmation ? "Core-confirmation-lost" : "normal"}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const value = { text: "f".repeat(70000) }, action = { key: "one", kind: "capacity" as const, target: capacityRef, input: null, config: null };
  let calls = 0, frames = 0, factID = "", actionID = "", armed = false, injected = false;
  const failures = new Map<string, string>(), commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind !== "core.suspend") return commit.call(this, batch);
    armed = loseConfirmation && !injected && !!(batch.request as any).initialWake;
    const restore = setWholeJsonLimitForTest(65536);
    try { return commit.call(this, batch); } catch (error) { failures.set(batch.kind, String(error)); throw error; } finally { restore(); armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; exec.call(this, sql); throw new Error("lost initial-wait Core confirmation"); }
    return exec.call(this, sql);
  });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; actionID = context.actionID; return { payload: { kind: "succeeded", value }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    frames++;
    if (input.wake.kind === "start") return { kind: "dispatch", actions: [action], continuation: { entry: "again", state: null }, wait: { all: ["one"] } };
    assert.equal(input.wake.kind, "results"); assert.equal(input.wake.facts.length, 1);
    const fact = input.wake.facts[0]!; assert.deepEqual(fact.outcome, { kind: "succeeded", value }); assert.equal(fact.actionID, actionID);
    if (input.continuation.entry === "again") { factID = fact.id; return { kind: "dispatch", actions: [action], continuation: { entry: "done", state: null }, wait: { all: ["one"] } }; }
    assert.equal(fact.id, factID); return { kind: "complete", outcome: { kind: "succeeded", value: true }, remainingActions: "cancel" };
  } });
  await node.start(); const receipt = await client.client.submit({ requestKey: "initial-wait-source", agent: agentRef, input: null, config: null });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "reused Fact Run completes", 5000)
    .catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], recovery: f.inspectRecovery(), frames, calls })); throw error; });
  assert.equal(calls, 1); assert.equal(frames, 3); assert.equal(injected, loseConfirmation);
  assert.equal(f.observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID]).length, 1);
  const wait = f.observer.query("SELECT * FROM waits WHERE run_id=? AND json_extract(wake_json,'$.encoding')='initial-wait-fact-witness-v1'", [receipt.runID])[0]!;
  assert.ok(wait); assert.ok(Buffer.byteLength(wait.wake_json as string) < 4096);
  const source = JSON.parse(wait.wake_json as string), record = f.observer.query("SELECT request_json FROM history WHERE operation_id=?", [source.operationID])[0]!;
  assert.ok(Buffer.byteLength(record.request_json as string) < 8192);
  const reader = new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
  try {
    const native = await readWaitWake(reader, wait, receipt.runID);
    assert.deepEqual(native.facts, [{ id: factID, actionID, actionKey: "one", outcome: { kind: "succeeded", value } }]);
    assert.deepEqual((readTransitionRequest<any>(reader, receipt.runID, record.request_json)).initialWake, native);
    await assert.rejects(readWaitWake(reader, { ...wait, id: "foreign-wait" }, receipt.runID), /Initial wait source identity mismatch/);
    await assert.rejects(readWaitWake(reader, { ...wait, wake_json: JSON.stringify({ ...source, operationID: "foreign-operation" }) }, receipt.runID), /Initial wait fact source/);
  } finally { reader.close(); }
  const history = await client.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 100 });
  const factEvents = history.items.filter(item => item.type === "wait.fact");
  assert.equal(factEvents.length, 2); for (const item of factEvents) assert.deepEqual((item.data as any).fact.outcome, { kind: "succeeded", value });
  await worker.close(); await f.restart();
  const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual((await reopened.client.getRun({ runID: receipt.runID })).outcome, { kind: "succeeded", value: true });
});
