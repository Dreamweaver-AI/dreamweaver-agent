import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ActionView, RunView } from "../src/contract/index.js";
import { createQueryAccess } from "../src/execution/queries.js";
import { cancellationGuard, SQLiteStore } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { batch, write } from "./fixtures/storage.js";

// T13 creates real child Runs; this fixture supplies only the durable links it
// will create so T12 can exercise ancestry without a public child implementation.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "harness-t12-ancestry-"));
  const store = new SQLiteStore(join(dir, "db.sqlite"), { clock: new ManualClock(1000) });
  const limits = { maxDepth: 2, maxActions: 4, maxFrames: 4, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null };
  const run = (id: string, parentActionID: string | null): RunView => ({ id, rootID: "root", parentActionID, revision: 0, agent: { id: "agent", version: "1" }, input: null, config: null,
    lifecycle: "suspended", continuation: { entry: "next", state: null }, wait: null, outcome: null, cancelRequested: false, cancellation: null, blocked: null,
    limits, rootActionCount: 3, frameCount: 1, createdAt: 1000, updatedAt: 1000, completedAt: null });
  const action = (id: string, runID: string, kind: "agent" | "capacity", settled = false): ActionView => {
    const original = { key: id, kind, target: { id: kind === "agent" ? "agent" : "echo", version: "1" }, input: null, config: null };
    return { id, runID, revision: 0, original, request: { ...original, policies: [] }, status: settled ? "settled" : "accepted", latestAttempt: null,
      executionCount: 0, checkpoint: { revision: 0, value: null }, outcome: settled ? { kind: "succeeded", value: "old" } : null,
      outcomeObservationID: settled ? "existing" : null, cancelRequested: false, cancellation: null, blocked: null, recheckRequested: false,
      remoteRunID: kind === "agent" ? "child" : null, latestObservation: null, createdAt: 1000, updatedAt: 1000, settledAt: settled ? 1000 : null };
  };
  const root = run("root", null), parent = action("parent", "root", "agent"), child = run("child", "parent"), pending = action("pending", "child", "capacity"), settled = action("settled", "child", "capacity", true);
  const insertRun = (value: RunView) => write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", [value.id, "alice", 0, 1, { json: value as never }, null]);
  const insertAction = (value: ActionView) => write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", [value.id, value.runID, value.request.key, 0, 0, { json: value.request as never }, value.outcome ? { json: value.outcome as never } : null, { json: value as never }]);
  store.commit(batch("tree", [insertRun(root), insertAction(parent), insertRun(child), insertAction(pending), insertAction(settled)]));
  const query = createQueryAccess(store);
  const principal = { principalID: "alice", roles: ["client" as const], operations: ["client.getAction" as const], definitions: [{ kind: "agent" as const, id: "agent" }, { kind: "capacity" as const, id: "echo" }] };
  async function getAction(actionID: string) {
    return await query.handle({ protocolVersion: "harness/1", requestID: "query", binding: { domainID: store.domainID, principalID: "alice" }, method: "client.getAction", params: { actionID } }, principal) as Promise<ActionView>;
  }
  return { store, query, principal, getAction, close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("T12 ancestor cancellation is visible in the same snapshot and fences a later child write", async t => {
  const f = fixture(); t.after(() => f.close());
  const childWrite = batch("child-business", [cancellationGuard({ kind: "action", id: "pending" }), write("UPDATE actions SET revision=revision+1 WHERE id=? AND revision=?", ["pending", 0])]);
  assert.equal(f.store.effectiveCancellation({ kind: "action", id: "pending" }), null);
  f.store.commit(batch("ancestor-cancel", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["root-barrier", "run", "root", null, { json: { source: "client", reason: null, requestedAt: 1000 } }])]));
  assert.throws(() => f.store.commit(childWrite));
  assert.equal(f.store.getCommit("child-business"), null);
  assert.equal(f.store.query("SELECT revision FROM actions WHERE id=?", ["pending"])[0]!.revision, 0);
  assert.deepEqual((await f.getAction("pending")).cancellation, { source: "parent", reason: null, requestedAt: 1000 });
  assert.equal((await f.getAction("pending")).cancelRequested, true);
  assert.deepEqual(f.query.authorizeRun("child", f.principal).cancellation, { source: "parent", reason: null, requestedAt: 1000 });
  assert.equal((await f.getAction("settled")).cancelRequested, false);
  assert.deepEqual((await f.getAction("settled")).outcome, { kind: "succeeded", value: "old" });
});

test("T12 first ancestor barrier retains its cause after a later child barrier", async t => {
  const f = fixture(); t.after(() => f.close());
  f.store.commit(batch("ancestor-completion", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["completion", "remaining_actions", "root", null, { json: { source: "completion", reason: "first", requestedAt: 1000 } }])]));
  f.store.commit(batch("later-child", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["later", "run", "child", null, { json: { source: "client", reason: "later", requestedAt: 1001 } }])]));
  assert.deepEqual((await f.getAction("parent")).cancellation, { source: "completion", reason: "first", requestedAt: 1000 });
  assert.deepEqual((await f.getAction("pending")).cancellation, { source: "parent", reason: "first", requestedAt: 1000 });
  assert.deepEqual(f.query.authorizeRun("child", f.principal).cancellation, { source: "parent", reason: "first", requestedAt: 1000 });
});

test("T12 a first direct child cancellation keeps its cause despite a later ancestor cancellation", async t => {
  const f = fixture(); t.after(() => f.close());
  f.store.commit(batch("first-child", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["first", "run", "child", null, { json: { source: "client", reason: "child", requestedAt: 1000 } }])]));
  f.store.commit(batch("later-root", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["later", "run", "root", null, { json: { source: "client", reason: "root", requestedAt: 1001 } }])]));
  assert.deepEqual(f.query.authorizeRun("child", f.principal).cancellation, { source: "client", reason: "child", requestedAt: 1000 });
  assert.deepEqual((await f.getAction("pending")).cancellation, { source: "parent", reason: "child", requestedAt: 1000 });
  assert.deepEqual((await f.getAction("parent")).cancellation, { source: "parent", reason: "root", requestedAt: 1001 });
});

test("T14 V24 negative control detects a child business write that omits the cancellation guard", t => {
  const f = fixture(); t.after(() => f.close());
  f.store.commit(batch("cancel-before-business", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["root-cancel", "run", "root", null, { json: { source: "client", reason: "stop", requestedAt: 1000 } }])]));
  const business = write("UPDATE actions SET revision=revision+1 WHERE id=? AND revision=?", ["pending", 0]);
  const invariant = () => assert.equal(f.store.query("SELECT revision FROM actions WHERE id=?", ["pending"])[0]!.revision, 0, "cancelled subtree accepted a business write");
  assert.throws(() => f.store.commit(batch("guarded-business", [cancellationGuard({ kind: "action", id: "pending" }), business])));
  invariant();
  // Deliberately remove only the gate in this isolated negative control.
  f.store.commit(batch("unguarded-business", [business]));
  assert.throws(invariant, /cancelled subtree accepted a business write/);
});

test("T13 child Run queries project the current root-wide Action count", t => {
  const f = fixture(); t.after(() => f.close());
  const child = JSON.parse(f.store.query("SELECT snapshot_json FROM runs WHERE id=?", ["child"])[0]!.snapshot_json as string);
  child.rootActionCount = 1;
  f.store.commit(batch("older-child-count", [write("UPDATE runs SET snapshot_json=? WHERE id=?", [{ json: child }, "child"])]));
  const result = f.query.authorizeRun("child", f.principal);
  assert.equal(result.rootActionCount, 3);
  assert.equal(result.revision, child.revision);
  assert.equal(JSON.parse(f.store.query("SELECT snapshot_json FROM runs WHERE id=?", ["child"])[0]!.snapshot_json as string).rootActionCount, 1);
});
