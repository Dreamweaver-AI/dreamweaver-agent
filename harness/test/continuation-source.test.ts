import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { SQLiteStore, readRunSnapshot, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["commit-after", "cancel-reopen", "active-reopen"] as const) test(`continuation source / ${mode}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand", "client.getHistory"); f.auth.replace(credentials);
  const state = { data: "c".repeat(90000), nested: [false, 23, null] };
  let calls = 0, frames = 0, held = false, reopened = false, armed = false, injected = false, release!: () => void;
  const gate = new Promise<void>(r => { release = r; }); t.after(release);
  const failures = new Map<string, string>();
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (mode === "active-reopen" && !reopened && batch.kind === "driver.reported" && this.query("SELECT number FROM frames WHERE id=?", [batch.subjectID])[0]?.number === 2) {
      held = true; throw harnessError("REVISION_CONFLICT", "Hold pure second Driver decision for restart");
    }
    if (!injected && (mode === "commit-after" && batch.kind === "core.suspend" || mode === "active-reopen" && batch.kind === "core.recovery_suspend")) armed = true;
    const restore = setWholeJsonLimitForTest(65536);
    try { return commit.call(this, batch); } catch (e) { failures.set(batch.kind, String(e)); throw e; } finally { restore(); armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; exec.call(this, sql); throw new Error("Lost Core COMMIT confirmation"); }
    return exec.call(this, sql);
  });
  let worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  let client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  function makeNode(session: typeof worker) {
    const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() {
      calls++; if (mode === "cancel-reopen") await gate;
      return { payload: { kind: "succeeded", value: true }, evidence: null, measurements: [] };
    } }, { create() { return {}; } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
      frames++;
      if (input.wake.kind === "start") return { kind: "dispatch", actions: [{ key: "work", kind: "capacity", target: capacityRef, input: null, config: null }],
        continuation: { entry: "next", state }, wait: { all: ["work"] } };
      assert.deepEqual(input.continuation, { entry: "next", state }); assert.equal(input.wake.facts.length, 1);
      return { kind: "complete", outcome: { kind: "succeeded", value: true }, remainingActions: "cancel" };
    } });
    return node;
  }
  await makeNode(worker).start();
  const receipt = await client.client.submit({ requestKey: mode, agent: agentRef, input: null, config: null });
  try {
    await eventually(() => calls === 1, "one Capacity invocation");
    const source = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!.snapshot_json as string).continuationSource;
    assert.ok(source); assert.equal(source.runID, receipt.runID);
    if (mode === "active-reopen" || mode === "cancel-reopen") {
      if (mode === "active-reopen") await eventually(() => held, "second frame held");
      await worker.close(); await f.restart(); reopened = true;
      client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
      assert.deepEqual((await client.client.getRun({ runID: receipt.runID })).continuation.state, state);
      assert.deepEqual(JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!.snapshot_json as string).continuationSource, source);
      if (mode === "active-reopen") {
        worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" })); await makeNode(worker).start();
      } else {
        const cancelled = await client.client.requestCancel({ requestKey: "cancel-state", runID: receipt.runID, reason: "test" });
        assert.deepEqual(cancelled.continuation.state, state);
        assert.deepEqual((await client.client.getCommand({ requestKey: "cancel-state" }))!.result, cancelled); release();
      }
    }
    await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "Run terminal", 5000);
    assert.equal(calls, 1);
    const view = await client.client.getRun({ runID: receipt.runID }); assert.deepEqual(view.continuation.state, state);
    assert.equal(view.outcome?.kind, mode === "cancel-reopen" ? "cancelled" : "succeeded");
    assert.equal(frames, mode === "cancel-reopen" ? 1 : mode === "active-reopen" ? 3 : 2);
    if (mode !== "cancel-reopen") assert.equal(injected, true);
    const snapshot = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!.snapshot_json as string;
    assert.ok(Buffer.byteLength(snapshot) < 4096);
    assert.throws(() => readRunSnapshot(f.observer, { ...JSON.parse(snapshot), continuationSource: { ...source, operationID: "wrong" } }), /Invalid continuation source/);
    for (const row of f.observer.query("SELECT input_json FROM frames")) assert.ok(Buffer.byteLength(row.input_json as string) < 8192);
    for (const row of f.observer.query("SELECT request_json,result_json FROM history WHERE type IN ('core.suspend','core.resume','core.recovery_suspend','core.recovery_resume','validation.claimed','cancel.request')")) {
      assert.ok(Buffer.byteLength(row.request_json as string) < 16384); assert.ok(Buffer.byteLength(row.result_json as string) < 16384);
    }
    assert.equal(f.observer.query("SELECT id FROM value_manifests WHERE id LIKE 'driver:%'").length, 1);
    const history = await client.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 100 });
    const dispatch = history.items.find(item => item.type === "run.decision_committed" && (item.data as any).decision?.kind === "dispatch");
    assert.deepEqual((dispatch?.data as any).decision.continuation.state, state);
  } catch (error) { t.diagnostic(JSON.stringify({ failures: [...failures], recovery: f.inspectRecovery(), work: f.observer.query("SELECT kind,stage FROM work_items"), calls, frames, injected })); throw error; }
});
