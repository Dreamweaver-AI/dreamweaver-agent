import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canonicalJson, type ActionView, type RunView } from "../src/contract/index.js";
import { prepareRemoteCompletion, verifyRemoteCompletion, verifyRemoteCompletionReferenced } from "../src/execution/remote-completion.js";
import { readActionSnapshot, reportOperationID, reportProjectionWrites, reportValueOwner, SQLiteStore, ValueStore } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "t13-remote-"));
  const databasePath = join(dir, "db.sqlite"), store = new SQLiteStore(databasePath);
  const parent: RunView = { id: "parent", rootID: "parent", parentActionID: null, revision: 0, agent: { id: "parent", version: "1" }, input: null, config: null, lifecycle: "suspended", continuation: { entry: "next", state: null }, wait: null, outcome: null, cancelRequested: false, cancellation: null, blocked: null, limits: { maxDepth: 2, maxActions: 4, maxFrames: 4, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null }, rootActionCount: 1, frameCount: 1, createdAt: 1, updatedAt: 1, completedAt: null };
  const original = { key: "child", kind: "agent" as const, target: { id: "child", version: "1" }, input: "input", config: null };
  const action: ActionView = { id: "action", runID: parent.id, revision: 0, original, request: { ...original, policies: [] }, status: "accepted", latestAttempt: null, executionCount: 0, checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null, cancelRequested: false, cancellation: null, blocked: null, recheckRequested: false, remoteRunID: "child", latestObservation: null, createdAt: 1, updatedAt: 1, settledAt: null };
  const child: RunView = { ...parent, id: "child", parentActionID: "action", agent: original.target, input: original.input, lifecycle: "started", continuation: { entry: "start", state: null }, frameCount: 0, revision: 0 };
  store.commit(batch("fixture", [
    write("INSERT INTO runs(id,principal_id,snapshot_json) VALUES(?,?,?)", [parent.id, "alice", { json: parent as never }]),
    write("INSERT INTO actions(id,run_id,action_key,request_json,snapshot_json) VALUES(?,?,?,?,?)", [action.id, parent.id, "child", { json: action.request as never }, { json: action as never }]),
    write("INSERT INTO runs(id,principal_id,snapshot_json) VALUES(?,?,?)", [child.id, "alice", { json: child as never }]),
    write("INSERT INTO remote_run_links(action_id,child_run_id) VALUES(?,?)", [action.id, child.id]),
  ]));
  const completed: RunView = { ...child, lifecycle: "completed", outcome: { kind: "succeeded", value: "answer" }, completedAt: 2, updatedAt: 2, revision: 1 };
  return { store, databasePath, child, completed, close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("T13 child completion and parent result roll back together on final write failure", async t => {
  const f = fixture(); t.after(() => f.close());
  f.completed.outcome = { kind: "succeeded", value: "x".repeat(90_000) };
  const result = (await prepareRemoteCompletion(f.store, f.child, f.completed, "core-op", 2))!;
  const childWrite = write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: f.completed as never }, "child", 0]);
  assert.throws(() => f.store.commit({ ...batch("fail", [childWrite, ...result.writes, write("UPDATE runs SET revision=9 WHERE id=?", ["missing"])]), factSnapshot: result.factSnapshot, events: result.events }));
  assert.equal(f.store.query("SELECT revision FROM runs WHERE id=?", ["child"])[0]!.revision, 0);
  assert.equal(f.store.query("SELECT * FROM action_observations").length, 0);
  assert.equal(f.store.query("SELECT * FROM facts").length, 0);
  f.store.commit({ ...batch("complete", [childWrite, ...result.writes]), factSnapshot: result.factSnapshot, events: result.events });
  const row = f.store.query("SELECT * FROM actions WHERE id=?", ["action"])[0]!;
  assert(Buffer.byteLength(row.snapshot_json as string) < 2000);
  const action = await readActionSnapshot(f.store, row);
  assert.deepEqual(action.outcome, f.completed.outcome);
  assert.equal(action.latestObservation?.source, "remote");
  assert.equal(action.latestObservation?.acceptedAsOutcome, true);
  assert.equal(action.latestAttempt, null); assert.equal(action.executionCount, 0);
  assert.equal(f.store.query("SELECT * FROM facts").length, 1);
});

test("T13 child completion rejects a different fixed Agent Ref", async t => {
  const f = fixture(); t.after(() => f.close());
  await assert.rejects(prepareRemoteCompletion(f.store, f.child, { ...f.completed, agent: { id: "other", version: "1" } }, "core-op", 2));
  assert.equal(f.store.query("SELECT * FROM action_observations").length, 0);
});

test("T13 direct child cancellation reaches the parent, while ancestor cancellation wins a race", async t => {
  const direct = fixture(); t.after(() => direct.close());
  const cancellation = { source: "client" as const, reason: "stop child", requestedAt: 2 };
  direct.store.commit(batch("child-cancel", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["child-barrier", "run", "child", null, { json: cancellation }])]));
  const cancelled: RunView = { ...direct.completed, cancelRequested: true, cancellation, outcome: { kind: "cancelled", reason: "stop child" } };
  const childResult = (await prepareRemoteCompletion(direct.store, direct.child, cancelled, "cancel-op", 2))!;
  direct.store.commit({ ...batch("direct", [write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: cancelled as never }, "child", 0]), ...childResult.writes]), events: childResult.events, factSnapshot: childResult.factSnapshot });
  assert.deepEqual(JSON.parse(direct.store.query("SELECT outcome_json FROM actions WHERE id=?", ["action"])[0]!.outcome_json as string), cancelled.outcome);

  const race = fixture(); t.after(() => race.close());
  const prepared = (await prepareRemoteCompletion(race.store, race.child, race.completed, "race-op", 2))!;
  race.store.commit(batch("parent-cancel", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["parent-barrier", "run", "parent", null, { json: cancellation }])]));
  const childWrite = write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: race.completed as never }, "child", 0]);
  assert.throws(() => race.store.commit({ ...batch("racing-completion", [childWrite, ...prepared.writes]), events: prepared.events, factSnapshot: prepared.factSnapshot }));
  assert.equal(race.store.query("SELECT revision FROM runs WHERE id=?", ["child"])[0]!.revision, 0);
  const late = (await prepareRemoteCompletion(race.store, race.child, race.completed, "late-op", 3))!;
  race.store.commit({ ...batch("late", [childWrite, ...late.writes]), events: late.events, factSnapshot: late.factSnapshot });
  const action = JSON.parse(race.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string);
  assert.equal(action.outcome, null); assert.equal(action.latestObservation.acceptedAsOutcome, false);
  assert.equal(race.store.query("SELECT * FROM facts").length, 0);
});

test("T13 unknown completion proof is bound to the original operation and parent evidence", async t => {
  const f = fixture(); t.after(() => f.close());
  const result = (await prepareRemoteCompletion(f.store, f.child, f.completed, "core-op", 2))!;
  const request = { remote: result.evidence };
  f.store.commit({ ...batch("core-op", [write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: f.completed as never }, "child", 0]), ...result.writes]), kind: "core.complete", subjectID: "child", request, events: result.events, factSnapshot: result.factSnapshot });
  assert.equal(verifyRemoteCompletion(f.store, f.completed, "core-op", request), true);
  assert.equal(verifyRemoteCompletion(f.store, f.completed, "other-op", request), false);
  assert.equal(verifyRemoteCompletion(f.store, f.completed, "core-op", { remote: { ...(result.evidence as object), factID: "forged" } } as never), false);
  assert.equal(verifyRemoteCompletion(f.store, { ...f.completed, agent: { id: "other", version: "1" } }, "core-op", request), false);
});

test("T13 completion atomically resolves a waiting parent and retains winner evidence", async t => {
  const f = fixture(); t.after(() => f.close());
  const parent = JSON.parse(f.store.query("SELECT snapshot_json FROM runs WHERE id=?", ["parent"])[0]!.snapshot_json as string) as RunView;
  const waiting = { ...parent, wait: { id: "wait", actionKeys: ["child"], deadlineAt: null, winner: null } };
  f.store.commit(batch("wait-fixture", [
    write("UPDATE runs SET snapshot_json=? WHERE id=? AND snapshot_json=?", [{ json: waiting as never }, "parent", canonicalJson(parent)]),
    write("INSERT INTO frames(id,run_id,number,input_json,state) VALUES(?,?,?,?,?)", ["frame", "parent", 1, { json: null }, "committed"]),
    write("INSERT INTO waits(id,run_id,frame_id,action_keys_json,deadline_at,winner,wake_json) VALUES(?,?,?,?,?,?,?)", ["wait", "parent", "frame", { json: ["child"] }, null, null, null]),
    write("INSERT INTO work_items(id,kind,subject_id,stage,available_at,payload_json) VALUES(?,?,?,?,?,?)", ["parent-work", "run", "parent", "waiting", 1, { json: null }]),
  ]));
  const result = (await prepareRemoteCompletion(f.store, f.child, f.completed, "core-wait", 2))!;
  const request = { remote: result.evidence };
  assert.throws(() => f.store.commit({ ...batch("core-wait-failure", [write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: f.completed as never }, "child", 0]), ...result.writes, write("UPDATE runs SET revision=9 WHERE id=?", ["missing"])]), kind: "core.complete", subjectID: "child", request, events: result.events, factSnapshot: result.factSnapshot }));
  assert.equal(f.store.query("SELECT revision FROM runs WHERE id=?", ["child"])[0]!.revision, 0);
  assert.equal(f.store.query("SELECT outcome_json FROM actions WHERE id=?", ["action"])[0]!.outcome_json, null);
  assert.equal(f.store.query("SELECT winner FROM waits WHERE id=?", ["wait"])[0]!.winner, null);
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE id=?", ["parent-work"])[0]!.stage, "waiting");
  assert.equal(f.store.query("SELECT * FROM facts").length, 0);
  assert.equal(f.store.query("SELECT * FROM action_observations").length, 0);
  f.store.commit({ ...batch("core-wait", [write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: f.completed as never }, "child", 0]), ...result.writes]), kind: "core.complete", subjectID: "child", request, events: result.events, factSnapshot: result.factSnapshot });
  assert.equal(f.store.query("SELECT winner FROM waits WHERE id=?", ["wait"])[0]!.winner, "results");
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE id=?", ["parent-work"])[0]!.stage, "wake");
  assert.equal(verifyRemoteCompletion(f.store, f.completed, "core-wait", request), true);
});

test("T13 completion rejects a child owned by a different principal", async t => {
  const f = fixture(); t.after(() => f.close());
  f.store.commit(batch("change-owner", [write("UPDATE runs SET principal_id=? WHERE id=?", ["mallory", "child"])]));
  await assert.rejects(prepareRemoteCompletion(f.store, f.child, f.completed, "core-op", 2));
  assert.equal(f.store.query("SELECT * FROM action_observations").length, 0);
});

for (const storage of ["inline", "reference"] as const) test(`T13 remote completion preserves ${storage} fact projection in its wait evidence`, async t => {
  const f = fixture(); t.after(() => f.close());
  const parent = JSON.parse(f.store.query("SELECT snapshot_json FROM runs WHERE id=?", ["parent"])[0]!.snapshot_json as string) as RunView;
  const waiting = { ...parent, wait: { id: "wait", actionKeys: ["one", "child"], deadlineAt: null, winner: null } };
  const capacity = { key: "one", kind: "capacity" as const, target: { id: "capacity", version: "1" }, input: null, config: null };
  const report = { kind: "report", value: { payload: { kind: "succeeded", value: "original" }, evidence: { receipt: "provider" }, measurements: [] } };
  f.store.commit(batch("mixed-wait-fixture", [
    write("UPDATE runs SET snapshot_json=? WHERE id=? AND snapshot_json=?", [{ json: waiting as never }, "parent", canonicalJson(parent)]),
    write("INSERT INTO actions(id,run_id,action_key,request_json) VALUES(?,?,?,?)", ["capacity-action", "parent", "one", { json: { ...capacity, policies: [] } }]),
    write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", ["incarnation", "node", "worker", "online", 100, 0, { json: {} }]),
    write("INSERT INTO business_attempts(id,action_id,number,epoch,node_id,worker_principal_id,incarnation,started_at) VALUES(?,?,?,?,?,?,?,?)", ["attempt", "capacity-action", 1, 1, "node", "worker", "incarnation", 1]),
    write("INSERT INTO frames(id,run_id,number,input_json,state) VALUES(?,?,?,?,?)", ["frame", "parent", 1, { json: null }, "committed"]),
    write("INSERT INTO waits(id,run_id,frame_id,action_keys_json,deadline_at,winner,wake_json) VALUES(?,?,?,?,?,?,?)", ["wait", "parent", "frame", { json: ["one", "child"] }, null, null, null]),
    write("INSERT INTO work_items(id,kind,subject_id,stage,available_at,payload_json) VALUES(?,?,?,?,?,?)", ["parent-work", "run", "parent", "waiting", 1, { json: null }]),
  ]));
  const operationID = reportOperationID("capacity-action", "attempt", "execute");
  if (storage === "reference") {
    const bytes = Buffer.from(canonicalJson(report)), owner = reportValueOwner(f.store.domainID, "capacity-action", "attempt", "execute");
    const ref = { id: "value", owner, encoding: "utf8-v1", length: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") };
    const values = new ValueStore(f.store, 10_000); values.begin(ref); values.append(ref.id, owner, 0, bytes); await values.seal(ref.id, owner);
    f.store.commit({ operationID, kind: "action.report_received", subjectID: "capacity-action", request: { actionID: "capacity-action", attemptID: "attempt", phase: "execute", reportID: "capacity-report", reportValue: ref },
      valuePublications: [ref], writes: [write("INSERT INTO action_reports(id,action_id,attempt_id,phase,assignment_id,report_json,report_value_id,authority_json,received_at) VALUES(?,?,?,?,?,?,?,?,?)",
        ["capacity-report", "capacity-action", "attempt", "execute", "attempt", { json: null }, ref.id, null, 1])], evidence: null, result: null });
  } else f.store.commit({ ...batch(operationID, [write("INSERT INTO action_reports(id,action_id,attempt_id,phase,assignment_id,report_json,authority_json,received_at) VALUES(?,?,?,?,?,?,?,?)",
    ["capacity-report", "capacity-action", "attempt", "execute", "attempt", { json: report }, null, 1])]), kind: "action.report_received", subjectID: "capacity-action",
    request: { actionID: "capacity-action", attemptID: "attempt", phase: "execute", assignmentID: "attempt", report } });
  f.store.commit(batch("project-fact", [...reportProjectionWrites("fact-view", "capacity-action", null, [{ reportID: "capacity-report", path: [], selector: "result" }]),
    write("INSERT INTO facts(id,run_id,action_id,outcome_json,outcome_projection_id) VALUES(?,?,?,?,?)", ["capacity-fact", "parent", "capacity-action", { json: null }, "fact-view"])]));
  const prepared = (await prepareRemoteCompletion(f.store, f.child, f.completed, "mixed-complete", 2))!;
  const request = { remote: prepared.evidence };
  const wake = (prepared.evidence as { resolvedWake: { facts: { actionID: string; outcome: unknown }[] } }).resolvedWake;
  assert.deepEqual(wake.facts.find(fact => fact.actionID === "capacity-action")?.outcome, report.value.payload);
  f.store.commit({ ...batch("mixed-complete", [write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: f.completed as never }, "child", 0]), ...prepared.writes]),
    kind: "core.complete", subjectID: "child", request, events: prepared.events, factSnapshot: prepared.factSnapshot });
  assert.equal(verifyRemoteCompletion(f.store, f.completed, "mixed-complete", request), false, "synchronous legacy proof fails closed for referenced fact");
  assert.equal(await verifyRemoteCompletionReferenced(f.store, f.completed, "mixed-complete", request), true);
  if (storage === "reference") {
    const exec = DatabaseSync.prototype.exec; let armed = true;
    t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
      if (armed && sql === "COMMIT") { armed = false; exec.call(this, sql); throw new Error("lost original commit acknowledgement"); }
      return exec.call(this, sql);
    });
    assert.throws(() => f.store.commit(batch("uncertain", [write("UPDATE work_items SET stage=? WHERE id=? AND stage=?", ["wake", "parent-work", "wake"])])));
    assert.equal(f.store.requiresRecovery, true);
    assert.equal(await verifyRemoteCompletionReferenced(f.store, f.completed, "mixed-complete", request), false, "old connection cannot establish evidence");
    f.store.recoverAuthority();
    assert.equal(await verifyRemoteCompletionReferenced(f.store, f.completed, "mixed-complete", request), true, "fenced recovery reads the original immutable fact");
    const challenger = new SQLiteStore(f.databasePath);
    try { assert.equal(await verifyRemoteCompletionReferenced(f.store, f.completed, "mixed-complete", request), false, "new coordinator fences the recovered evidence reader"); }
    finally { challenger.close(); }
  }
});
