import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { harnessError, type ActionView, type Json, type NodeRPCRequest, type RunView } from "../src/contract/index.js";
import { NodeService } from "../src/capacity/index.js";
import { ActionService } from "../src/execution/action.js";
import { createReportService } from "../src/execution/reports.js";
import { BusinessLeaseService } from "../src/execution/lease.js";
import { SQLiteStore, type SQLWrite } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";
import { agentRef, capacityRef, registration, eventually } from "./fixtures/node.js";

const limits = { maxDepth: 1, maxActions: 100, maxFrames: 10, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null };
type Route = "start" | "finalize" | "action";
async function fixture(route: Route) {
  const directory = mkdtempSync(join(tmpdir(), "harness-t09-queue-"));
  const clock = { time: 1000, now() { return this.time; }, advance(ms: number) { this.time += ms; } }, store = new SQLiteStore(join(directory, "db.sqlite"), { clock });
  const leases = new BusinessLeaseService(store, { clock, ttlMs: 5000 });
  const actions = new ActionService(store, { clock, maxValueBytes: 100000, maxPayloadBytes: 1000000, canDispatchRun: () => true });
  const authorize = (payload: { principalID: string }) => { if (payload.principalID === "blocked") throw harnessError("FORBIDDEN", "test subject revoked"); };
  const service = new NodeService(store, { clock, sessionTTLms: 10000, assignmentTTLms: 5000 }, authorize, 100000, () => true, leases, actions);
  const registered = { ...registration("node-a"), definitions: [{ kind: "agent" as const, ref: agentRef }, { kind: "capacity" as const, ref: capacityRef, supportsReconcile: true }] };
  const envelope = (method: string, params: unknown) => ({ protocolVersion: "harness/1", requestID: "test", binding: { domainID: store.domainID, principalID: "worker" }, method, params }) as NodeRPCRequest;
  await service.handle(envelope("register", registered), "worker");
  const writes: SQLWrite[] = [];
  for (let i = 0; i < 65; i++) {
    const number = String(i).padStart(3, "0"), runID = `run-${number}`, frameID = `frame-${number}`, actionID = `action-${number}`;
    const badSubject = i < 64 && (route !== "action" || i >= 32);
    const principal = badSubject ? "blocked" : "alice";
    const run: RunView = { id: runID, rootID: runID, parentActionID: null, revision: 0, agent: agentRef, input: null, config: null,
      lifecycle: route === "start" ? null : route === "finalize" ? "started" : "suspended", continuation: { entry: "start", state: null }, wait: null, outcome: null,
      cancelRequested: false, cancellation: null, blocked: null, limits, rootActionCount: route === "action" ? 1 : 0, frameCount: route === "start" ? 0 : 1,
      createdAt: 1000, updatedAt: 1000, completedAt: null };
    writes.push(write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", [runID, principal, 0, run.frameCount, { json: run as never }, route === "start" ? null : { json: { state: run.lifecycle } }]));
    if (route === "start") {
      writes.push(write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", [`work-${number}`, "run", runID, "start", 0, 1000, { json: null }, null]));
      writes.push(write("INSERT INTO start_jobs(id,agent_id,agent_version,principal_id,coordinator_epoch,state) VALUES(?,?,?,?,?,?)", [runID, agentRef.id, agentRef.version, principal, store.coordinatorEpoch, "pending"]));
    } else if (route === "finalize") {
      const input = { frameID, run: { id: runID, rootID: runID, parentActionID: null, agent: agentRef, input: null, config: null, limits }, continuation: { entry: "start", state: null }, wake: { kind: "start" } };
      writes.push(write("INSERT INTO frames(id,run_id,number,input_json,state) VALUES(?,?,?,?,?)", [frameID, runID, 1, { json: input as never }, "open"]));
      writes.push(write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", [`work-${number}`, "run", runID, "finalize", 0, 1000, { json: null }, null]));
      writes.push(write("INSERT INTO finalize_jobs(id,run_id,agent_id,agent_version,principal_id,input_json,coordinator_epoch,state) VALUES(?,?,?,?,?,?,?,?)", [frameID, runID, agentRef.id, agentRef.version, principal, { json: input as never }, store.coordinatorEpoch, "pending"]));
    } else {
      const original = { key: "one", kind: "capacity" as const, target: capacityRef, input: null, config: null };
      const request = { ...original, policies: i < 32 ? [{ ref: { id: "missing-policy", version: "1" }, config: null }] : [] };
      const action: ActionView = { id: actionID, runID, revision: 0, original, request, status: "accepted", latestAttempt: null, executionCount: 0, checkpoint: { revision: 0, value: null }, outcome: null,
        outcomeObservationID: null, cancelRequested: false, cancellation: null, blocked: null, recheckRequested: false, remoteRunID: null, latestObservation: null, createdAt: 1000, updatedAt: 1000, settledAt: null };
      writes.push(write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", [actionID, runID, "one", 0, 0, { json: request as unknown as Json }, null, { json: action as never }]));
      writes.push(write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", [`work-${number}`, "action", actionID, "accepted", 0, 1000, { json: null }, null]));
    }
  }
  store.commit(batch(`seed-${route}`, writes));
  return { clock, store, service, envelope, registered, close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

for (const route of ["start", "finalize", "action"] as const) for (const revoke of [false, true]) {
  test(`T09 ${route} queue yields after filtered page and ${revoke ? "rechecks worker access" : "reaches eligible tail"}`, async t => {
    const f = await fixture(route); t.after(() => f.close());
    let yielded = false, checks = 0;
    setImmediate(() => { yielded = true; });
    const request = f.envelope("claim", { nodeID: f.registered.nodeID, incarnation: f.registered.incarnation, claimRequestID: `queue-${route}-${revoke}` });
    const claim = Promise.resolve(f.service.handle(request, "worker", () => { checks++; if (revoke && yielded) throw harnessError("FORBIDDEN", "worker revoked during yield"); }));
    if (revoke) {
      await assert.rejects(claim, (error: unknown) => (error as { info?: { code?: string } }).info?.code === "FORBIDDEN");
      assert.equal(f.store.query("SELECT * FROM business_attempts").length, 0);
      assert.equal(f.store.query("SELECT * FROM business_leases").length, 0);
    } else {
      const result = await claim as { assignment: Record<string, unknown> | null };
      assert(result.assignment); assert.equal(result.assignment.runID, "run-064");
      assert.equal(result.assignment[route], true);
      if (route === "action") assert.equal(result.assignment.actionID, "action-064");
    }
    assert.equal(yielded, true); assert(checks >= 2);
  });
}

for (const scenario of ["unresolved", "expired", "settled", "invalid"] as const) test(`T15 explicit recheck of a cancelled Action: ${scenario}`, async t => {
  const expireReportLease = scenario === "expired";
  const f = await fixture("action"); t.after(() => f.close());
  const runRow = f.store.query("SELECT snapshot_json FROM runs WHERE id=?", ["run-064"])[0]!;
  const actionRow = f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action-064"])[0]!;
  const run = JSON.parse(runRow.snapshot_json as string) as RunView;
  const action = JSON.parse(actionRow.snapshot_json as string) as ActionView;
  const cancellation = { source: "client" as const, reason: "stop", requestedAt: 1000 };
  const outcome = { kind: "cancelled" as const, reason: "stop" };
  Object.assign(run, { outcome, lifecycle: "completed", cancelRequested: true, cancellation, completedAt: 1000 });
  Object.assign(action, { outcome, status: "settled", cancelRequested: true, cancellation, settledAt: 1000, recheckRequested: true, blocked: { code: "RECONCILIATION_REQUIRED", message: "unknown", details: null } });
  f.store.commit(batch("queue-explicit-recheck", [
    write("UPDATE runs SET snapshot_json=? WHERE id=?", [{ json: run as never }, run.id]),
    write("UPDATE actions SET snapshot_json=?,outcome_json=? WHERE id=?", [{ json: action as never }, { json: outcome as never }, action.id]),
    write("UPDATE work_items SET stage=? WHERE kind=? AND subject_id=?", ["recheck", "action", action.id]),
    write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["root-cancel", "run", run.id, null, { json: cancellation as never }]),
  ]));
  const identity = { nodeID: f.registered.nodeID, incarnation: f.registered.incarnation };
  let claim = await f.service.handle(f.envelope("claim", { ...identity, claimRequestID: "explicit-recheck" }), "worker") as { assignment: any };
  assert.equal(claim.assignment.actionID, action.id);
  assert.equal(claim.assignment.mode, "recheck-only");
  assert.equal(claim.assignment.stage, "reconcile");
  const after = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]!.snapshot_json as string) as ActionView;
  assert.equal(after.recheckRequested, false);
  assert.deepEqual(after.outcome, outcome);
  assert.equal(after.settledAt, 1000);
  assert.equal(after.latestAttempt?.mode, "recheck-only");
  assert.equal(f.store.query("SELECT mode FROM action_attempt_state WHERE attempt_id=?", [claim.assignment.attemptID])[0]!.mode, "recheck-only");
  const old = claim.assignment;
  f.clock.advance(5001);
  claim = await f.service.handle(f.envelope("claim", { ...identity, claimRequestID: "recover-recheck" }), "worker") as { assignment: any };
  assert.notEqual(claim.assignment.attemptID, old.attemptID);
  assert.equal(claim.assignment.mode, "recheck-only");
  assert.equal(claim.assignment.stage, "reconcile");
  assert.throws(() => f.service.handle(f.envelope("verifyLease", { ...identity, grant: old.lease }), "worker"));
  const params = { ...identity, grant: claim.assignment.lease, actionID: action.id, attemptID: claim.assignment.attemptID };
  assert.deepEqual(f.service.handle(f.envelope("verifyLease", { ...identity, grant: claim.assignment.lease }), "worker"), { valid: true });
  assert.throws(() => f.service.handle(f.envelope("dispatchAction", { ...params, dispatchRequestID: "forbidden" }), "worker"));
  assert.throws(() => f.service.handle(f.envelope("checkpointAction", { ...params, operationID: "forbidden", expectedRevision: 0, value: null }), "worker"));
  assert.equal(f.store.query("SELECT COUNT(*) n FROM history WHERE type=? AND subject_id=?", ["attempt.execute_dispatched", action.id])[0]!.n, 0);
  const reports = createReportService(f.store, { clock: f.clock, pollMs: 10, prepareTimeoutMs: 1000, retryAfterMs: 100,
    authorizePrincipal() {}, authorizeWorker() {}, authorizeOperator() {}, canDispatchRun: () => false });
  reports.start(); t.after(() => reports.close());
  await f.service.handle(f.envelope("reportAction", { ...params, assignmentID: claim.assignment.attemptID, phase: "reconcile", report: { kind: "report", value: {
    payload: scenario === "settled" || scenario === "invalid" ? { kind: "settled", result: { kind: "failed", error: { code: "EXTERNAL_FAILED", message: "known failure", details: null } } } : { kind: "unresolved", reason: { code: "UNKNOWN", message: "still unknown", details: null } }, evidence: scenario === "invalid" ? null : { checked: true }, measurements: [] } } }), "worker");
  if (expireReportLease) f.clock.advance(5001);
  const observed = await eventually(() => {
    const current = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]!.snapshot_json as string) as ActionView;
    return current.latestObservation ? current : false;
  }, "recheck observation");
  assert.deepEqual(observed.outcome, outcome);
  assert.equal(observed.settledAt, 1000);
  assert.equal(observed.latestObservation!.acceptedAsOutcome, false);
  assert.equal(observed.blocked?.code ?? null, scenario === "settled" || expireReportLease || scenario === "invalid" ? "RECONCILIATION_REQUIRED" : "UNKNOWN");
  assert.equal(observed.recheckRequested, false);
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE kind=? AND subject_id=?", ["action", action.id])[0]!.stage, expireReportLease ? "blocked" : "done");
});
