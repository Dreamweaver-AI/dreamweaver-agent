import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const kind of ["core.start", "core.complete"] as const) {
  test(`T06 ${kind} atomic batch rolls back at its last write and can then complete`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const original = SQLiteStore.prototype.commit;
    let attempts = 0, release = false;
    t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
      if (batch.kind !== kind || release) return original.call(this, batch);
      attempts++;
      return original.call(this, { ...batch, writes: [...batch.writes, { sql: "UPDATE runs SET revision=revision WHERE id=? AND revision=?", params: [batch.subjectID, -1], expectChanges: 1 }] });
    });
    const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
    await node.start();
    const receipt = await client.client.submit({ requestKey: kind, agent: agentRef, input: "echo", config: null });
    await eventually(() => attempts > 0, `${kind} injected failure`);
    const run = await client.client.getRun({ runID: receipt.runID });
    const frames = f.observer.query("SELECT * FROM frames WHERE run_id=?", [run.id]);
    const proofs = f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", [kind, run.id]);
    assert.equal(proofs.length, 0);
    if (kind === "core.start") {
      assert.equal(run.lifecycle, null); assert.equal(run.frameCount, 0); assert.equal(frames.length, 0);
      assert.equal(f.observer.query("SELECT core_json FROM runs WHERE id=?", [run.id])[0]!.core_json, null);
    } else {
      assert.equal(run.lifecycle, "started"); assert.equal(run.outcome, null); assert.equal(run.completedAt, null);
      assert.equal(run.frameCount, 1); assert.equal(frames.length, 1); assert.equal(frames[0]!.state, "open");
      assert.equal(f.observer.query("SELECT * FROM history WHERE type='run.completed' AND subject_id=?", [run.id]).length, 0);
    }
    release = true;
    await eventually(() => f.observer.query("SELECT * FROM history WHERE type='core.complete' AND subject_id=?", [run.id]).length === 1, "completion after rollback");
    const finished = await client.client.getRun({ runID: run.id });
    assert.equal(finished.lifecycle, "completed"); assert.equal(finished.frameCount, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", [kind, run.id]).length, 1);
  });
}

for (const kind of ["core.start", "core.complete"] as const) for (const when of ["before", "after"] as const) {
  test(`T06 ${kind} ${when} COMMIT unknown preserves original evidence and stops the use case`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const originalCommit = SQLiteStore.prototype.commit, originalExec = DatabaseSync.prototype.exec;
    let operationID = "", fired = false, driverCalls = 0;
    t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
      if (batch.kind !== kind || fired) return originalCommit.call(this, batch);
      fired = true; operationID = batch.operationID;
      DatabaseSync.prototype.exec = function(this: DatabaseSync, sql: string) {
        if (sql === "COMMIT" && when === "before") throw new Error("injected before COMMIT");
        const result = originalExec.call(this, sql);
        if (sql === "COMMIT" && when === "after") throw new Error("injected lost COMMIT acknowledgement");
        return result;
      };
      try { return originalCommit.call(this, batch); } finally { DatabaseSync.prototype.exec = originalExec; }
    });
    const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { driverCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
    await node.start();
    const receipt = await client.client.submit({ requestKey: `${kind}-${when}`, agent: agentRef, input: "echo", config: null });
    await eventually(() => fired, `${kind} injected unknown`);
    const proof = f.observer.getCommit(operationID);
    assert.equal(Boolean(proof), when === "after");
    const row = f.observer.query("SELECT * FROM runs WHERE id=?", [receipt.runID])[0]!;
    const view = JSON.parse(row.snapshot_json as string);
    const frames = f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]);
    if (kind === "core.start") {
      assert.equal(view.lifecycle, when === "after" ? "started" : null);
      assert.equal(view.frameCount, when === "after" ? 1 : 0);
      assert.equal(frames.length, when === "after" ? 1 : 0);
      assert.equal(driverCalls, 0);
    } else {
      assert.equal(view.lifecycle, when === "after" ? "completed" : "started");
      assert.equal(frames.length, 1); assert.equal(frames[0]!.state, when === "after" ? "committed" : "open");
      assert.equal(Boolean(view.outcome), when === "after");
      assert.equal(f.observer.query("SELECT * FROM history WHERE type='run.completed' AND subject_id=?", [receipt.runID]).length, when === "after" ? 1 : 0);
    }
    assert.equal(f.observer.query("SELECT * FROM history WHERE operation_id=?", [operationID]).length, when === "after" ? 1 : 0);
  });
}
