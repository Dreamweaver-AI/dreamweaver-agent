import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJson, harnessError, type ActionView, type Json, type RunView } from "../src/contract/index.js";
import { ActionService } from "../src/execution/action.js";
import { BusinessLeaseService } from "../src/execution/lease.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { batch, write } from "./fixtures/storage.js";

function fixture(options: { executionCount?: number; maxValueBytes?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "harness-t09-action-")), clock = new ManualClock(1000);
  const store = new SQLiteStore(join(directory, "db.sqlite"), { clock });
  const run: RunView = { id: "run", rootID: "run", parentActionID: null, revision: 0, agent: { id: "agent", version: "1" }, input: null, config: null,
    lifecycle: "suspended", continuation: { entry: "next", state: null }, wait: { id: "wait", actionKeys: ["one"], deadlineAt: null, winner: null }, outcome: null,
    cancelRequested: false, cancellation: null, blocked: null, limits: { maxDepth: 1, maxActions: 2, maxFrames: 2, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null },
    rootActionCount: 1, frameCount: 1, createdAt: 1000, updatedAt: 1000, completedAt: null };
  const original = { key: "one", kind: "capacity" as const, target: { id: "echo", version: "1" }, input: "fixed", config: null };
  const action: ActionView = { id: "action", runID: run.id, revision: 0, original, request: { ...original, policies: [] }, status: "accepted", latestAttempt: null,
    executionCount: options.executionCount ?? 0, checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null, cancelRequested: false, cancellation: null, blocked: null,
    recheckRequested: false, remoteRunID: null, latestObservation: null, createdAt: 1000, updatedAt: 1000, settledAt: null };
  store.commit(batch("fixture", [
    write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", [run.id, "alice", 0, 1, { json: run as never }, { json: { state: "suspended" } }]),
    write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", [action.id, run.id, "one", 0, 0, { json: action.request as never }, null, { json: action as never }]),
    write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", ["work", "action", action.id, "accepted", 0, 1000, { json: null }, null]),
    write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", ["inc-a", "node-a", "worker-a", "online", 10000, 1000, { json: {} }]),
    write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", ["inc-b", "node-b", "worker-b", "online", 10000, 1000, { json: {} }]),
  ]));
  const leases = new BusinessLeaseService(store, { clock, ttlMs: 500 });
  const service = new ActionService(store, { clock, maxValueBytes: options.maxValueBytes ?? 100000, maxPayloadBytes: 1000000, canDispatchRun: () => true });
  function claim(node: "a" | "b", requestID: string, recheckOnly = false) {
    const grant = leases.claim({ kind: "action", subjectID: action.id, nodeID: `node-${node}`, workerPrincipalID: `worker-${node}`, incarnation: `inc-${node}`, claimRequestID: requestID });
    assert(grant);
    const prepared = service.prepareClaim(grant);
    if (recheckOnly) {
      // T15 owns public recheck creation; this internal fixture seeds its declared mode.
      const state = prepared.writes.find(item => item.sql.startsWith("INSERT INTO action_attempt_state"))!;
      state.params[2] = "recheck-only"; state.params[4] = "reconcile";
      const update = prepared.writes.find(item => item.sql.startsWith("UPDATE actions SET revision"))!;
      const value = update.params[1] as unknown as { json: ActionView };
      value.json.latestAttempt!.mode = "recheck-only";
      prepared.events = prepared.events.map(event => ({ ...event, data: { ...(event.data as Record<string, Json>), mode: "recheck-only", stage: "reconcile" } }));
    }
    store.commit({ ...batch(`prepared-${requestID}`, prepared.writes), events: prepared.events });
    return grant;
  }
  return { clock, store, service, claim, close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("T12 locked effectiveCancellation guard rejects a barrier introduced after dispatch precheck; removing it breaks the same oracle", t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "guard-negative");
  const original = f.store.commit.bind(f.store);
  let rejectedOperation = "", bypassed = false;
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (input.kind !== "action.execute_intent") return original(input);
    original(batch("controlled-remaining-actions-barrier", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["barrier", "remaining_actions", "run", null, { json: { source: "completion", reason: null, requestedAt: 1000 } }])]));
    assert(input.writes.some(item => item.sql === "CHECK_EFFECTIVE_CANCELLATION"));
    assert.throws(() => original(input));
    rejectedOperation = input.operationID;
    assert.equal(f.store.getCommit(input.operationID), null);
    const assertNoDispatch = () => {
      const action = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string);
      assert.equal(action.executionCount, 0);
      assert.equal(f.store.query("SELECT execute_dispatched FROM action_attempt_state WHERE attempt_id=?", [grant.attemptID!])[0]!.execute_dispatched, 0);
    };
    assertNoDispatch();
    // Isolated test-only mutation: remove the real transaction guard from the same batch.
    const unsafe = { ...input, writes: input.writes.filter(item => item.sql !== "CHECK_EFFECTIVE_CANCELLATION") };
    const receipt = original(unsafe);
    assert.throws(assertNoDispatch, error => {
      t.diagnostic(JSON.stringify({ negativeControl: "cancellation-guard", baseline: "intent rejected", mutant: "execute intent committed after cancellation barrier", detected: true,
        operationID: input.operationID, assertion: (error as Error).message }));
      return error instanceof assert.AssertionError;
    });
    bypassed = true;
    return receipt;
  });
  f.service.dispatch({ grant, actionID: "action", attemptID: grant.attemptID!, dispatchRequestID: "guard-negative" });
  assert(rejectedOperation); assert(bypassed);
  assert.equal(f.store.getCommit(rejectedOperation)?.kind, "action.execute_intent");
});
