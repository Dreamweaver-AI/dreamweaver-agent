import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { write } from "./fixtures/storage.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T13 Agent dispatch creates one child atomically with suspension", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  const childRef = { id: agentRef.id, version: "2" };
  let release = false, failures = 0;
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind !== "core.suspend" || release) return originalCommit.call(this, batch);
    failures++;
    return originalCommit.call(this, { ...batch, writes: [...batch.writes, write("UPDATE runs SET revision=revision+0 WHERE id=? AND revision=?", [batch.subjectID, -1])] });
  });
  const a = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const b = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = a.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = b.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: "child input", config: { fixed: true } }], wait: { all: ["child"] } };
  } });
  target.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" }; } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "t13-dispatch-atomic", agent: agentRef, input: null, config: null });
    await eventually(() => failures > 0, "injected suspension rollback");
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
    assert.equal(f.observer.query("SELECT * FROM runs").length, 1);
    assert.equal((await client.client.getRun({ runID: receipt.runID })).rootActionCount, 0);
    release = true;
    const actionRow = await eventually(() => f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID])[0], "agent action committed");
    const action = JSON.parse(actionRow.snapshot_json as string);
    assert(action.remoteRunID);
    assert.equal(action.latestAttempt, null); assert.equal(action.executionCount, 0);
    assert.deepEqual(action.checkpoint, { revision: 0, value: null }); assert.equal(action.recheckRequested, false);
    const children = f.observer.query("SELECT * FROM runs WHERE parent_action_id=?", [action.id]);
    assert.equal(children.length, 1); assert.equal(children[0]!.id, action.remoteRunID);
    const child = JSON.parse(children[0]!.snapshot_json as string);
    assert.equal(child.rootID, receipt.runID); assert.equal(children[0]!.principal_id, "alice");
    assert.deepEqual(child.agent, childRef); assert.deepEqual(child.input, "child input"); assert.deepEqual(child.config, { fixed: true });
    assert.equal(f.observer.query("SELECT * FROM action_attempt_state WHERE action_id=?", [action.id]).length, 0);
  } finally { release = true; }
});
