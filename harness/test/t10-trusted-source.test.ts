import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJson, harnessError, type ActionView, type Json, type RunView } from "../src/contract/index.js";
import { ActionService } from "../src/execution/action.js";
import { BusinessLeaseService } from "../src/execution/lease.js";
import { TrustedReportSources } from "../src/execution/trusted-report-sources.js";
import { createReportService } from "../src/execution/reports.js";
import { createRunCore } from "../../core/src/run-core.js";
import type { TransitionProposal } from "../../core/src/confirmation.js";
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

test("T10 trusted operator source identities cannot collide when principal and request key contain separators", t => {
  const f = fixture(); t.after(() => f.close());
  const command = (principal: string, requestKey: string, value: string) => {
    const request = { requestKey, actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "succeeded", value }, measurements: [] }, evidence: { authorization: "fixture" } };
    return write("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", [principal, requestKey, "resolveAction", { json: request }, `fingerprint-${value}`, "pending", null, null, 1000, 1000]);
  };
  f.store.commit(batch("trusted-commands", [command("a:b", "c", "first"), command("a", "b:c", "second")]));
  const authorized: string[] = [];
  const sources = new TrustedReportSources(f.store, (principal, _request, action) => { authorized.push(principal); assert.equal(action.id, "action"); });
  const first = sources.operator({ principalID: "a:b", requestKey: "c" });
  const second = sources.operator({ principalID: "a", requestKey: "b:c" });
  assert.notEqual(first.sourceID, second.sourceID);
  assert.deepEqual(first.outcome, { kind: "succeeded", value: "first" });
  assert.deepEqual(second.outcome, { kind: "succeeded", value: "second" });
  assert.deepEqual(authorized, ["a:b", "a"]);
  assert.throws(() => sources.operator({ principalID: "a:b", requestKey: "b:c" }));
  const denied = new TrustedReportSources(f.store, () => { throw harnessError("FORBIDDEN", "test denial"); });
  assert.throws(() => denied.operator({ principalID: "a", requestKey: "b:c" }));
  f.store.commit({ ...batch("trusted-guard-first", first.guards), subjectID: "action" });
  const action = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string);
  f.store.commit(batch("change-action-revision", [write("UPDATE actions SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: { ...action, revision: 1 } }, "action", 0])]));
  assert.throws(() => f.store.commit({ ...batch("stale-trusted-guard", second.guards), subjectID: "action" }));
});

test("T10 internal trusted operator observation comes from an authorized pending command and deduplicates", t => {
  const f = fixture(); t.after(() => f.close());
  const request = { requestKey: "key", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "failed", error: { code: "MANUAL", message: "reviewed", details: null } }, measurements: [{ name: "checks", value: 1, unit: null }] }, evidence: { ticket: "controlled" } };
  f.store.commit(batch("operator-command", [write("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", ["operator", "key", "resolveAction", { json: request }, "fingerprint", "pending", null, null, 1000, 1000])]));
  let authorized = 0;
  const service = createReportService(f.store, { clock: f.clock, pollMs: 1, prepareTimeoutMs: 1000, retryAfterMs: 10, authorizePrincipal() {}, authorizeWorker() {}, authorizeOperator(principal) { assert.equal(principal, "operator"); authorized++; }, canDispatchRun: () => true });
  t.after(() => service.close());
  assert.throws(() => service.acceptTrustedOperator({ principalID: "forged", requestKey: "key" }));
  assert.throws(() => service.acceptTrustedRemote({ actionID: "action", childRunID: "forged" }));
  const first = service.acceptTrustedOperator({ principalID: "operator", requestKey: "key" });
  assert.deepEqual(service.acceptTrustedOperator({ principalID: "operator", requestKey: "key" }), first);
  assert.equal(authorized, 2);
  const action = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string);
  assert.equal(action.outcome, null); assert.equal(action.latestObservation.id, first.observationID);
  assert.equal(action.latestObservation.source, "operator"); assert.equal(action.latestObservation.acceptedAsOutcome, false);
  assert.equal(f.store.query("SELECT * FROM action_observations WHERE action_id=?", ["action"]).length, 1);
  assert.equal(f.store.query("SELECT * FROM action_measurements WHERE observation_id=?", [first.observationID]).length, 1);
  assert.equal(f.store.query("SELECT * FROM facts WHERE action_id=?", ["action"]).length, 0);
});

test("T10 negative control: replacing the trusted source identity on replay breaks the same-source uniqueness oracle", t => {
  const f = fixture(); t.after(() => f.close());
  const request = { requestKey: "key", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "failed", error: { code: "MANUAL", message: "reviewed", details: null } }, measurements: [{ name: "checks", value: 1, unit: null }] }, evidence: { ticket: "controlled" } };
  f.store.commit(batch("operator-command", [write("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", ["operator", "key", "resolveAction", { json: request }, "fingerprint", "pending", null, null, 1000, 1000])]));
  const service = createReportService(f.store, { clock: f.clock, pollMs: 1, prepareTimeoutMs: 1000, retryAfterMs: 10, authorizePrincipal() {}, authorizeWorker() {}, authorizeOperator() {}, canDispatchRun: () => true });
  t.after(() => service.close());
  const identity = { principalID: "operator", requestKey: "key" };
  service.acceptTrustedOperator(identity);
  const verifyOneSource = () => {
    assert.equal(f.store.query("SELECT * FROM action_observations WHERE action_id=?", ["action"]).length, 1);
    assert.equal(f.store.query("SELECT * FROM action_measurements").length, 1);
  };
  service.acceptTrustedOperator(identity);
  verifyOneSource();
  // Fault injection changes the actual source identity produced by the trusted
  // intake while the same persisted command is replayed, bypassing its real dedupe.
  const original = TrustedReportSources.prototype.operator;
  t.mock.method(TrustedReportSources.prototype, "operator", function(this: TrustedReportSources, input: { principalID: string; requestKey: string }) {
    const source = original.call(this, input);
    return { ...source, sourceID: `${source.sourceID}:fault` };
  });
  service.acceptTrustedOperator(identity);
  assert.throws(verifyOneSource, assert.AssertionError);
  assert.equal(f.store.query("SELECT * FROM action_observations WHERE action_id=?", ["action"]).length, 2);
  assert.equal(f.store.query("SELECT * FROM action_measurements").length, 2);
});

for (const mode of ["valid", "missing-link", "wrong-mapping", "wrong-principal", "wrong-ref", "bad-validation", "missing-proof", "illegal-core"] as const) {
  test(`T10 internal remote source requires persisted child and validation evidence: ${mode}`, async t => {
    const f = fixture(); t.after(() => f.close());
    const parent = JSON.parse(f.store.query("SELECT snapshot_json FROM runs WHERE id=?", ["run"])[0]!.snapshot_json as string) as RunView;
    const existing = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string) as ActionView;
    const childRef = { id: "child-agent", version: "1" }, request = { key: "remote", kind: "agent" as const, target: childRef, input: "child-input", config: null, policies: [] };
    const original = { key: request.key, kind: request.kind, target: request.target, input: request.input, config: request.config };
    const action: ActionView = { ...existing, id: "remote-action", original, request, remoteRunID: "child" };
    const outcome = { kind: "succeeded" as const, value: "child-result" };
    const child: RunView = { ...parent, id: "child", rootID: "run", parentActionID: mode === "wrong-mapping" ? "action" : "remote-action", agent: mode === "wrong-ref" ? { ...childRef, version: "2" } : childRef,
      lifecycle: "completed", outcome, revision: 1, frameCount: 1, completedAt: 1000 };
    const handle = createRunCore("child");
    const started = await handle.start(async () => "accepted");
    let proposal!: TransitionProposal;
    const core = await handle.complete({ executionToken: started.executionToken, outcome: "succeeded" }, async next => { proposal = next; return "accepted"; });
    // The negative fixture corrupts both matching copies; equality alone must not validate Core.
    const storedCore = mode === "illegal-core" ? { ...core, executionToken: "forged" } : core;
    const storedProposal = mode === "illegal-core" ? { ...proposal, after: storedCore } : proposal;
    const decision = { kind: "complete", outcome, remainingActions: "cancel" };
    const payload = { kind: "agent", ref: child.agent, phase: "output", value: mode === "bad-validation" ? "other" : outcome.value, config: child.config,
      principalID: "alice", operation: "client.submit", context: { runID: "child", frameID: "child-frame", decision } };
    const conclusion = { valid: true, issue: null };
    const writes = [
      write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", ["remote-action", "run", "remote", 0, 0, { json: request }, null, { json: action as never }]),
      write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", ["child", mode === "wrong-principal" ? "mallory" : "alice", 1, 1, { json: child as never }, { json: storedCore as never }]),
      write("INSERT INTO frames(id,run_id,number,input_json,state) VALUES(?,?,?,?,?)", ["child-frame", "child", 1, { json: null }, "committed"]),
      write("INSERT INTO frame_candidates(frame_id,decision_json,created_at) VALUES(?,?,?)", ["child-frame", { json: decision }, 1000]),
      write("INSERT INTO prepare_rounds(id,owner_kind,owner_id,principal_id,phase,number,prepare_timeout_ms,created_at,deadline_at,state) VALUES(?,?,?,?,?,?,?,?,?,?)", ["child-round", "frame", "child-frame", "alice", "output", 1, 1000, 1000, 2000, "accepted"]),
      write("INSERT INTO validation_jobs(id,round_id,payload_json,state,assignment_id,assignment_epoch,node_incarnation,assignment_deadline_at,report_json) VALUES(?,?,?,?,?,?,?,?,?)", ["child-job", "child-round", { json: payload as never }, "accepted", "child-assignment", 1, "inc-a", 1500, { json: conclusion }]),
    ];
    if (mode !== "missing-link") writes.push(write("INSERT INTO remote_run_links(action_id,child_run_id) VALUES(?,?)", ["remote-action", "child"]));
    f.store.commit(batch(`remote-fixture-${mode}`, writes));
    if (mode !== "missing-proof") f.store.commit({ operationID: proposal.operationID, kind: "core.complete", subjectID: "child", request: { proposal: storedProposal, frameID: "child-frame", decision, validation: { roundID: "child-round", jobID: "child-job", payload, conclusion } } as never, writes: [], evidence: storedProposal as never, result: null });
    const service = createReportService(f.store, { clock: f.clock, pollMs: 1, prepareTimeoutMs: 1000, retryAfterMs: 10, authorizePrincipal() {}, authorizeWorker() {}, authorizeOperator() {}, canDispatchRun: () => true });
    t.after(() => service.close());
    if (mode !== "valid") {
      assert.throws(() => service.acceptTrustedRemote({ actionID: "remote-action", childRunID: "child" }));
      assert.equal(f.store.query("SELECT * FROM action_observations WHERE action_id=?", ["remote-action"]).length, 0);
    } else {
      const result = service.acceptTrustedRemote({ actionID: "remote-action", childRunID: "child" });
      assert.deepEqual(service.acceptTrustedRemote({ actionID: "remote-action", childRunID: "child" }), result);
      assert.throws(() => service.acceptTrustedRemote({ actionID: "remote-action", childRunID: "forged" }));
      const persisted = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["remote-action"])[0]!.snapshot_json as string);
      assert.equal(persisted.outcome, null); assert.equal(persisted.latestObservation.id, result.observationID);
      assert.equal(persisted.latestObservation.source, "remote"); assert.equal(persisted.latestObservation.acceptedAsOutcome, false);
      assert.deepEqual(persisted.latestObservation.result, outcome);
      assert.equal(f.store.query("SELECT * FROM action_observations WHERE action_id=?", ["remote-action"]).length, 1);
      assert.equal(f.store.query("SELECT * FROM facts WHERE action_id=?", ["remote-action"]).length, 0);
    }
  });
}

