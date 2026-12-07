import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const mode of ["before", "after"] as const) test(`T13 unknown dispatch ${mode} commit keeps the original child identity`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const childRef = { id: agentRef.id, version: "2" };
  let operationID = "", injections = 0, calls = 0;
  const original = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind !== "core.suspend") return original.call(this, batch);
    if (injections++) throw harnessError("REVISION_CONFLICT", "Unexpected replacement operation");
    operationID = batch.operationID;
    if (mode === "after") original.call(this, batch);
    throw harnessError("INTERNAL_ERROR", "injected unknown dispatch", { operationID }, "uncertain");
  });
  const a = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const b = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const parent = a.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const child = b.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  parent.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    calls++;
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: null, config: null }], wait: { all: ["child"] } };
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  child.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: "child" }, remainingActions: "cancel" }; } });
  await child.start(); await parent.start();
  const receipt = await client.client.submit({ requestKey: `t13-unknown-${mode}`, agent: agentRef, input: null, config: null });
  await eventually(() => operationID !== "", "dispatch unknown injected");
  if (mode === "before") {
    assert.equal(f.observer.getCommit(operationID), null);
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
    assert.equal(f.observer.query("SELECT * FROM runs").length, 1);
    assert.equal(f.observer.query("SELECT * FROM remote_run_links").length, 0);
    assert.equal((await client.client.getRun({ runID: receipt.runID })).rootActionCount, 0);
  } else {
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return !!(row && JSON.parse(row.snapshot_json as string).outcome); }, "original suspended Core resumes and completes");
    assert(f.observer.getCommit(operationID));
    const actions = f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]); assert.equal(actions.length, 1);
    const action = JSON.parse(actions[0]!.snapshot_json as string);
    assert.equal(f.observer.query("SELECT * FROM runs WHERE parent_action_id=?", [action.id]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM remote_run_links WHERE action_id=? AND child_run_id=?", [action.id, action.remoteRunID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type='core.suspend' AND subject_id=?", [receipt.runID]).length, 1);
    assert.equal(calls, 2);
  }
  assert.equal(injections, 1);
});
