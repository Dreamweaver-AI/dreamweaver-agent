import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const scenario of ["unchanged", "changed", "unrelated", "bypass"] as const) test(`T16 child completion unknown ${scenario}`, { timeout: 20_000 }, async t => {
  const changed = scenario === "changed" || scenario === "bypass";
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const childRef = { id: "test.witness-child", version: "1" };
  const credentials = nodeCredentials();
  for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: childRef.id });
  f.auth.replace(credentials);
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let parentID = "", childID = "", operationID = "", armed = false, injected = false, entered = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (!injected && childID && input.kind === "core.complete" && input.subjectID === childID) {
      operationID = input.operationID;
      if (changed || scenario === "unrelated") {
        const other = new SQLiteStore(f.databasePath, { coordinatorEpoch: this.coordinatorEpoch, clock: f.clock });
        try {
          if (scenario === "unrelated") {
            const session = other.query("SELECT incarnation, expires_at FROM node_sessions WHERE state='online' LIMIT 1")[0];
            if (!session) throw new Error("missing node session");
            other.commit(batch("unrelated-write", [write("UPDATE node_sessions SET expires_at=? WHERE incarnation=? AND expires_at=?", [session.expires_at as number, session.incarnation as string, session.expires_at as number])]));
          } else other.commit(batch("parent-mutation", [write("UPDATE runs SET epoch=epoch+1 WHERE id=?", [parentID])]));
        } finally { other.close(); }
      }
      armed = true;
    }
    try { return commit.call(this, input); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; throw new Error("injected child completion before COMMIT"); }
    return exec.call(this, sql);
  });
  if (scenario === "bypass") t.mock.method(SQLiteStore.prototype, "recoveryWitnessUnchanged", () => true);
  const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const targetSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "child", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: null, config: null }], wait: { all: ["child"] } };
    return { kind: "complete", outcome: { kind: "succeeded", value: "parent done" }, remainingActions: "cancel" };
  } });
  target.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, async advance() {
    entered = true; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "child done" }, remainingActions: "cancel" };
  } });
  try {
    await target.start(); await origin.start();
    const submitted = await client.client.submit({ requestKey: `parent-witness-${scenario}`, agent: agentRef, input: null, config: null });
    parentID = submitted.runID;
    const action = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [parentID])[0]; const value = row && JSON.parse(row.snapshot_json as string); return value?.remoteRunID ? value : false; }, "child mapping");
    childID = action.remoteRunID;
    await eventually(() => entered, "child Driver held");
    const oldEpoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    release();
    await eventually(() => injected && f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === oldEpoch + 1, "reopened authority");
    assert.ok(operationID); assert.equal(f.observer.getCommit(operationID), null);
    if (scenario === "changed") {
      await new Promise<void>(resolve => setTimeout(resolve, 50));
      await assert.rejects(client.client.getRun({ runID: parentID }));
      const child = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [childID])[0]!.snapshot_json as string);
      const currentAction = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]!.snapshot_json as string);
      assert.equal(child.outcome, null); assert.equal(currentAction.outcome, null);
      assert.equal(f.observer.query("SELECT id FROM facts WHERE action_id=?", [action.id]).length, 0);
      assert.equal(f.observer.getCommit("parent-mutation")?.operationID, "parent-mutation");
    } else {
      const parent = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [parentID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "child and parent finish after proven rejection");
      assert.equal(parent.outcome.kind, "succeeded");
      const currentAction = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]!.snapshot_json as string);
      assert.equal(currentAction.remoteRunID, childID); assert.equal(currentAction.outcome.kind, "succeeded");
      assert.equal(f.observer.query("SELECT action_id FROM remote_run_links WHERE action_id=? AND child_run_id=?", [action.id, childID]).length, 1);
      if (scenario === "unrelated") assert.equal(f.observer.getCommit("unrelated-write")?.operationID, "unrelated-write");
      if (scenario === "bypass") {
        assert.equal(f.observer.getCommit("parent-mutation")?.operationID, "parent-mutation");
        // Negative control: without the witness this invariant detects that an
        // unknown was rejected despite a concurrent parent-state change.
        assert.throws(() => assert.equal(currentAction.outcome, null, "changed parent state must keep the operation isolated"), /changed parent state must keep the operation isolated/);
      }
    }
  } finally { release(); }
});
