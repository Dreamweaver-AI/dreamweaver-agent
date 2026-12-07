import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness, type RunView } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { write } from "./fixtures/storage.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const mode of ["normal", "rollback", "unknown-after"] as const) test(`T13 ${mode} child admission history shares the unique dispatch transaction`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const childRef = { id: agentRef.id, version: "2" };
  let release = mode !== "rollback", failures = 0, unknown = false;
  const originalCommit = SQLiteStore.prototype.commit;
  if (mode !== "normal") t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (input.kind === "core.suspend") {
      if (!release) {
        failures++;
        return originalCommit.call(this, { ...input, writes: [...input.writes, write("UPDATE runs SET revision=revision+0 WHERE id=? AND revision=-1", [input.subjectID])] });
      }
      if (mode === "unknown-after" && !unknown) {
        unknown = true;
        originalCommit.call(this, input);
        throw harnessError("INTERNAL_ERROR", "test committed dispatch confirmation lost", { operationID: input.operationID }, "uncertain");
      }
    }
    return originalCommit.call(this, input);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    return input.wake.kind === "start"
      ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: "fixed child input", config: { fixed: true } }], wait: { all: ["child"] } }
      : { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  target.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "complete", outcome: { kind: "succeeded", value: "child done" }, remainingActions: "cancel" };
  } });
  try {
    await target.start(); await origin.start();
    const request = { requestKey: `child-history-${mode}`, agent: agentRef, input: null, config: null };
    const submitted = await client.client.submit(request);
    if (mode === "rollback") {
      await eventually(() => failures > 0, "dispatch final-write failure");
      assert.equal(f.observer.query("SELECT id FROM runs WHERE parent_action_id IS NOT NULL").length, 0);
      assert.equal(f.observer.query("SELECT id FROM history WHERE type='run.accepted' AND subject_id<>?", [submitted.runID]).length, 0);
      release = true;
    }
    await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0];
      return row && JSON.parse(row.snapshot_json as string).outcome || false;
    }, "parent completion");
    assert.deepEqual(await client.client.submit(request), submitted);
    const children = f.observer.query("SELECT * FROM runs WHERE parent_action_id IS NOT NULL");
    assert.equal(children.length, 1);
    const child = JSON.parse(children[0]!.snapshot_json as string) as RunView;
    const admissions = f.observer.query("SELECT * FROM history WHERE type='run.accepted' AND subject_id=?", [child.id]);
    assert.equal(admissions.length, 1);
    const admission = admissions[0]!;
    const data = JSON.parse(admission.data_json as string);
    assert.equal(data.runID, child.id); assert.equal(data.rootID, submitted.runID);
    assert.equal(data.parentActionID, child.parentActionID); assert.equal(data.principalID, "alice");
    assert.deepEqual(data.agent, childRef); assert.deepEqual(data.input, "fixed child input"); assert.deepEqual(data.config, { fixed: true });
    assert.deepEqual(data.limits, child.limits);
    const dispatch = f.observer.query("SELECT operation_id,request_json FROM history WHERE type='core.suspend' AND subject_id=?", [submitted.runID]);
    assert.equal(dispatch.length, 1); assert.equal(admission.request_json, dispatch[0]!.request_json);
    assert.equal(JSON.parse(dispatch[0]!.request_json as string).children[0].id, child.id);
    assert.equal(unknown, mode === "unknown-after");
  } finally { release = true; }
});
