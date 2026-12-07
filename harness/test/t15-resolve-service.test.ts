import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createResolveService } from "../src/execution/resolve.js";
import { createRecheckService } from "../src/execution/recheck.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { HarnessError, harnessError, type ActionView, type ResolveActionRequest, type RunView } from "../src/contract/index.js";
import { ManualClock } from "./fixtures/control.js";
import { batch, write } from "./fixtures/storage.js";
import { eventually } from "./fixtures/node.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { readActionSnapshot, readFactOutcome } from "../src/persistence/index.js";
import { readCommandRequest } from "../src/persistence/command-value.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "harness-t15-resolve-")), clock = new ManualClock(1000), store = new SQLiteStore(join(dir, "db.sqlite"), { clock });
  const limits = { maxDepth: 1, maxActions: 2, maxFrames: 2, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null };
  const run: RunView = { id: "run", rootID: "run", parentActionID: null, revision: 0, agent: { id: "agent", version: "1" }, input: null, config: null,
    lifecycle: "suspended", continuation: { entry: "next", state: null }, wait: null, outcome: null, cancelRequested: false, cancellation: null, blocked: null,
    limits, rootActionCount: 1, frameCount: 1, createdAt: 1000, updatedAt: 1000, completedAt: null };
  const original = { key: "one", kind: "capacity" as const, target: { id: "capacity", version: "1" }, input: null, config: null };
  const action: ActionView = { id: "action", runID: run.id, revision: 0, original, request: { ...original, policies: [] }, status: "running", latestAttempt: null, executionCount: 1,
    checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null, cancelRequested: false, cancellation: null,
    blocked: { code: "RECONCILIATION_REQUIRED", message: "unknown", details: null }, recheckRequested: false, remoteRunID: null, latestObservation: null, createdAt: 1000, updatedAt: 1000, settledAt: null };
  store.commit({ ...batch("seed", [
    write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", [run.id, "alice", 0, 1, { json: run as never }, null]),
    write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", [action.id, run.id, "one", 0, 0, { json: action.request as never }, null, { json: action as never }]),
    write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", ["action-work", "action", action.id, "blocked", 0, 1000, { json: null }, null]),
    write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", ["inc", "node", "worker", "online", 10000, 1000, { json: {} }]),
  ]), events: [{ type: "action.accepted", subjectID: action.id, data: { frameID: "frame" } }] });
  const principal = { principalID: "admin", roles: ["admin" as const], operations: ["admin.resolveAction" as const], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity" as const, id: "capacity" }] };
  let allowed = true;
  const service = createResolveService(store, { clock, prepareTimeoutMs: 100, retryAfterMs: 10, pollMs: 1, authorizeAction() { if (!allowed) throw harnessError("FORBIDDEN", "revoked"); return action; }, authorizeOperator() { if (!allowed) throw harnessError("FORBIDDEN", "revoked"); } });
  function validate(valid: boolean) {
    const job = store.query("SELECT * FROM validation_jobs")[0]!;
    store.commit(batch("validation", [write("UPDATE validation_jobs SET state=?,assignment_id=?,assignment_epoch=?,node_incarnation=?,assignment_deadline_at=?,report_json=? WHERE id=? AND state=?", ["accepted", "assignment", 1, "inc", 1050, { json: valid ? { valid: true, issue: null } : { valid: false, issue: { code: "OUTPUT_VALIDATION_FAILED", message: "bad", details: null } } }, job.id as string, "pending"])]));
  }
  return { store, clock, service, principal, validate, setAllowed(value: boolean) { allowed = value; }, close() { service.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("large operator command reuses one committed source across observation, receipt, outcome and history", { timeout: 5000 }, async t => {
  const f = fixture(); t.after(() => f.close());
  const commit = f.store.commit.bind(f.store);
  t.mock.method(f.store, "commit", (batch: CommitBatch) => { const restore = setWholeJsonLimitForTest(32768); try { return commit(batch); } finally { restore(); } });
  const value = { text: "v".repeat(20000) }, evidence = { receipt: "e".repeat(18000) };
  const request: ResolveActionRequest = { requestKey: "large", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "succeeded", value }, measurements: [] }, evidence };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key='large'")[0]?.status === "pending", "large command registered");
  f.validate(true); const result = await pending;
  assert.deepEqual(result.outcome, { kind: "succeeded", value }); assert.deepEqual(result.latestObservation?.evidence, evidence);
  assert.deepEqual(await f.service.resolveAction(request, f.principal), result);
  await assert.rejects(f.service.resolveAction({ ...request, evidence: { receipt: "different" } }, f.principal), (error: any) => error.info?.code === "REQUEST_CONFLICT");
  const command = f.store.query("SELECT * FROM commands WHERE request_key='large'")[0]!;
  assert.deepEqual(readCommandRequest(f.store, command.request_json), request);
  assert.deepEqual((await readActionSnapshot(f.store, f.store.query("SELECT * FROM actions WHERE id='action'")[0]!)).outcome, result.outcome);
  assert.deepEqual(await readFactOutcome(f.store, f.store.query("SELECT * FROM facts WHERE action_id='action'")[0]!), result.outcome);
  for (const row of f.store.query("SELECT request_json,result_json FROM commands WHERE request_key='large'")) for (const field of [row.request_json, row.result_json]) assert.ok(Buffer.byteLength(field as string) < 4096);
  for (const row of f.store.query("SELECT snapshot_json FROM action_observations")) assert.ok(Buffer.byteLength(row.snapshot_json as string) < 4096);
  assert.equal(f.store.query("SELECT id FROM value_manifests WHERE id LIKE 'command-value:%'").length, 1);
});

for (const committed of [false, true]) test(`operator staging and original identity survive ${committed ? "lost registration response" : "registration failure before publication"}`, { timeout: 5000 }, async t => {
  const f = fixture(); t.after(() => f.close());
  const request: ResolveActionRequest = { requestKey: "registration-fault", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "succeeded", value: "v".repeat(20000) }, measurements: [] }, evidence: { receipt: "reviewed" } };
  const commit = f.store.commit.bind(f.store); let injected = false;
  t.mock.method(f.store, "commit", (batch: CommitBatch) => {
    if (!injected && batch.kind === "action.resolve_registered") { injected = true; if (committed) commit(batch); throw harnessError("INTERNAL_ERROR", "Injected registration response failure", null, "uncertain"); }
    return commit(batch);
  });
  await assert.rejects(f.service.resolveAction(request, f.principal), (error: any) => error.info?.disposition === "uncertain");
  assert.equal(f.store.query("SELECT request_key FROM commands WHERE request_key=?", [request.requestKey]).length, committed ? 1 : 0);
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "original identity registered");
  f.validate(true); const result = await pending;
  assert.deepEqual(await f.service.resolveAction(request, f.principal), result);
  assert.equal(f.store.query("SELECT id FROM value_manifests WHERE id LIKE 'command-value:%'").length, 1);
  assert.equal(f.store.query("SELECT value_id FROM command_value_staging").length, 0);
});

for (const valid of [true, false]) test(`operator report remains pending then atomically accepts ${valid ? "valid" : "invalid"} output`, async t => {
  const f = fixture(); t.after(() => f.close());
  const request: ResolveActionRequest = { requestKey: "resolve", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "succeeded", value: "fixed" }, measurements: [] }, evidence: { receipt: "independent" } };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "operator registration commits");
  assert.equal(f.store.query("SELECT status FROM commands WHERE request_key=?", ["resolve"])[0]!.status, "pending");
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_observations")[0]!.n, 0);
  f.validate(valid);
  const result = await pending;
  assert.equal(result.outcome?.kind, valid ? "succeeded" : "failed");
  assert.equal(result.latestObservation?.validated, valid);
  assert.equal(result.latestObservation?.acceptedAsOutcome, valid);
  assert.equal(f.store.query("SELECT status FROM commands WHERE request_key=?", ["resolve"])[0]!.status, "applied");
  assert.equal(f.store.query("SELECT COUNT(*) n FROM facts WHERE action_id=?", ["action"])[0]!.n, 1);
  assert.deepEqual(await f.service.resolveAction(request, f.principal), result);
});

test("operator timeout is a durable rejection and a late validator cannot apply the command", async t => {
  const f = fixture(); t.after(() => f.close());
  const request: ResolveActionRequest = { requestKey: "timeout", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "succeeded", value: "fixed" }, measurements: [] }, evidence: { receipt: "independent" } };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "operator registration commits");
  f.clock.advance(100);
  await assert.rejects(pending, (error: any) => error.info?.code === "VERSION_UNAVAILABLE" && error.info?.disposition === "rejected");
  f.validate(true);
  await assert.rejects(f.service.resolveAction(request, f.principal), (error: any) => error.info?.code === "VERSION_UNAVAILABLE");
  assert.equal(f.store.query("SELECT status FROM commands WHERE request_key=?", ["timeout"])[0]!.status, "rejected");
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE kind='action' AND subject_id=?", ["action"])[0]!.stage, "blocked");
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_observations")[0]!.n, 0);
  assert.equal(f.store.query("SELECT COUNT(*) n FROM facts")[0]!.n, 0);
});

test("operator command loses revision race to cancellation without adding an observation", async t => {
  const f = fixture(); t.after(() => f.close());
  const request: ResolveActionRequest = { requestKey: "cancel-race", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "failed", error: { code: "FAIL", message: "known", details: null } }, measurements: [] }, evidence: { receipt: "independent" } };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "operator registration commits");
  const row = f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!;
  const action = JSON.parse(row.snapshot_json as string) as ActionView;
  const cancellation = { source: "client" as const, reason: "stop", requestedAt: 1000 };
  const outcome = { kind: "cancelled" as const, reason: "stop" };
  const next = { ...action, revision: 1, status: "settled", cancelRequested: true, cancellation, outcome, settledAt: 1000 };
  f.store.commit(batch("cancel-wins", [
    write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["cancel", "action", "run", "action", { json: cancellation as never }]),
    write("UPDATE actions SET revision=?,snapshot_json=?,outcome_json=? WHERE id=? AND revision=?", [1, { json: next as never }, { json: outcome as never }, "action", 0]),
    write("UPDATE work_items SET stage=? WHERE kind='action' AND subject_id=? AND stage=?", ["done", "action", "operator_pending"]),
  ]));
  f.validate(true);
  // No scanner turn occurs between the authoritative cancellation and deadline.
  f.clock.advance(100);
  await assert.rejects(pending, (error: any) => error.info?.code === "REVISION_CONFLICT");
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_observations")[0]!.n, 0);
  assert.equal(f.store.query("SELECT COUNT(*) n FROM facts")[0]!.n, 0);
  assert.deepEqual(JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string).outcome, outcome);
});



test("operator loses authority while pending: caller receives uncertain and no output is accepted", async t => {
  const f = fixture(); t.after(() => f.close());
  const request: ResolveActionRequest = { requestKey: "revoked", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "failed", error: { code: "FAIL", message: "known", details: null } }, measurements: [] }, evidence: { receipt: "provider" } };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "operator registration commits");
  f.setAllowed(false); f.validate(true);
  await assert.rejects(pending, (error: any) => error.info?.disposition === "uncertain");
  assert.equal(f.store.query("SELECT status FROM commands WHERE request_key=?", ["revoked"])[0]!.status, "pending");
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_observations")[0]!.n, 0);
  f.setAllowed(true);
  const result = await f.service.resolveAction(request, f.principal);
  assert.equal(result.outcome?.kind, "failed");
});

test("cancelled operator settlement preserves the prior unknown reason and terminal time", async t => {
  const f = fixture(); t.after(() => f.close());
  const action = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string) as ActionView;
  const cancellation = { source: "client" as const, reason: "stop", requestedAt: 1000 }, outcome = { kind: "cancelled" as const, reason: "stop" };
  const next = { ...action, revision: 1, status: "settled", cancelRequested: true, cancellation, outcome, settledAt: 1000, blocked: { code: "EXTERNAL_STILL_RUNNING", message: "old request not known stopped", details: null } };
  f.store.commit(batch("cancelled-action", [
    write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["cancel", "action", "run", "action", { json: cancellation as never }]),
    write("UPDATE actions SET revision=?,snapshot_json=?,outcome_json=? WHERE id=? AND revision=?", [1, { json: next as never }, { json: outcome as never }, "action", 0]),
    write("UPDATE work_items SET stage=? WHERE kind='action' AND subject_id=? AND stage=?", ["done", "action", "blocked"]),
  ]));
  const request: ResolveActionRequest = { requestKey: "cancel-observe", actionID: "action", expectedRevision: 1, resolution: { kind: "settle", result: { kind: "failed", error: { code: "FAIL", message: "claimed result", details: null } }, measurements: [] }, evidence: { receipt: "claimed" } };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "operator registration commits");
  f.validate(true);
  const result = await pending;
  assert.deepEqual(result.outcome, outcome); assert.equal(result.settledAt, 1000);
  assert.equal(result.blocked?.code, "EXTERNAL_STILL_RUNNING"); assert.equal(result.latestObservation?.acceptedAsOutcome, false);
  assert.equal(f.store.query("SELECT COUNT(*) n FROM facts")[0]!.n, 0);
});

test("pending operator work times out even after manager authority is revoked", async t => {
  const f = fixture(); t.after(() => f.close()); f.service.start();
  const request: ResolveActionRequest = { requestKey: "revoke-timeout", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "failed", error: { code: "FAIL", message: "known", details: null } }, measurements: [] }, evidence: { receipt: "provider" } };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "operator registration commits");
  f.setAllowed(false); f.clock.advance(100);
  await assert.rejects(pending, (error: any) => error.info?.disposition === "uncertain");
  for (let i = 0; i < 100 && f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]!.status === "pending"; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]!.status, "rejected");
  f.setAllowed(true);
  await assert.rejects(f.service.resolveAction(request, f.principal), (error: any) => error.info?.code === "VERSION_UNAVAILABLE");
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_observations")[0]!.n, 0);
});

for (const boundary of ["release", "expire"] as const) test(`operator admission rereads a lease that changes at the commit boundary: ${boundary}`, async t => {
  const f = fixture(); t.after(() => f.close());
  f.store.commit(batch("seed-active-lease", [
    write("UPDATE actions SET epoch=? WHERE id=? AND epoch=?", [1, "action", 0]),
    write("INSERT INTO business_leases(kind,subject_id,epoch,node_id,worker_principal_id,incarnation,expires_at,released,attempt_id,attempt_number) VALUES(?,?,?,?,?,?,?,?,?,?)", ["action", "action", 1, "node", "worker", "inc", 1100, 0, "old-attempt", 1]),
  ]));
  const commit = f.store.commit.bind(f.store); let injected = false;
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (!injected && input.kind === "action.resolve_registered") {
      injected = true;
      if (boundary === "release") commit(batch("release-race", [write("UPDATE business_leases SET released=1 WHERE kind='action' AND subject_id=? AND epoch=? AND released=0", ["action", 1])]));
      else f.clock.advance(100);
    }
    return commit(input);
  });
  const request: ResolveActionRequest = { requestKey: `lease-${boundary}`, actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "failed", error: { code: "FAIL", message: "known", details: null } }, measurements: [] }, evidence: { receipt: "provider" } };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "operator registration commits");
  assert.equal(injected, true); assert.equal(f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]!.status, "pending");
  f.validate(true); const result = await pending; assert.equal(result.outcome?.kind, "failed");
});


for (const boundary of ["release", "expire"] as const) test(`recheck admission rereads a lease changed at the commit boundary: ${boundary}`, async t => {
  const f = fixture(); t.after(() => f.close());
  f.store.commit(batch("seed-recheck-lease", [
    write("UPDATE actions SET epoch=? WHERE id=? AND epoch=?", [1, "action", 0]),
    write("INSERT INTO business_leases(kind,subject_id,epoch,node_id,worker_principal_id,incarnation,expires_at,released,attempt_id,attempt_number) VALUES(?,?,?,?,?,?,?,?,?,?)", ["action", "action", 1, "node", "worker", "inc", 1100, 0, "old-attempt", 1]),
    write("INSERT INTO capacity_reconciliation_support(id,version,supported,revision) VALUES(?,?,?,?)", ["capacity", "1", 1, 0]),
  ]));
  const commit = f.store.commit.bind(f.store); let injected = false;
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (!injected && input.kind === "action.recheck_rejected") {
      injected = true;
      if (boundary === "release") commit(batch("recheck-release-race", [write("UPDATE business_leases SET released=1 WHERE kind='action' AND subject_id=? AND epoch=? AND released=0", ["action", 1])]));
      else f.clock.advance(100);
    }
    return commit(input);
  });
  const grant = { ...f.principal, operations: ["admin.recheckAction" as const] };
  const service = createRecheckService(f.store, { clock: f.clock, authorizeAction() { return JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string) as ActionView; } });
  const result = await service.recheckAction({ requestKey: `recheck-lease-${boundary}`, actionID: "action", expectedRevision: 0, reason: "verify" }, grant);
  assert.equal(injected, true); assert.equal(result.recheckRequested, true);
  assert.equal(f.store.query("SELECT status FROM commands WHERE request_key=?", [`recheck-lease-${boundary}`])[0]!.status, "applied");
});

test("recheck revalidates authorization after awaiting the Action snapshot", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = { ...f.principal, operations: ["admin.recheckAction" as const] };
  const service = createRecheckService(f.store, { clock: f.clock, authorizeAction() {
    return JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string) as ActionView;
  } });
  let checks = 0;
  await assert.rejects(service.recheckAction({ requestKey: "revoked-during-snapshot", actionID: "action", expectedRevision: 0, reason: "verify" }, grant, () => {
    if (++checks === 2) throw harnessError("FORBIDDEN", "revoked");
    return grant;
  }), (error: unknown) => error instanceof HarnessError && error.info.code === "FORBIDDEN");
  assert.equal(checks, 2);
  assert.equal(f.store.query("SELECT id FROM history WHERE operation_id=?", ['recheck:["admin","revoked-during-snapshot"]']).length, 0);
  assert.equal(f.store.query("SELECT * FROM commands WHERE request_key=?", ["revoked-during-snapshot"]).length, 0);
  assert.equal(f.store.query("SELECT revision FROM actions WHERE id=?", ["action"])[0]!.revision, 0);
});


test("operator state conflict committed before the deadline wins over a late scan", async t => {
  const f = fixture(); t.after(() => f.close());
  const request: ResolveActionRequest = { requestKey: "state-before-deadline", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "failed", error: { code: "FAIL", message: "known", details: null } }, measurements: [] }, evidence: { receipt: "provider" } };
  const pending = f.service.resolveAction(request, f.principal);
  await eventually(() => f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending", "operator registration commits");
  f.store.commit(batch("state-wins", [write("UPDATE work_items SET stage=? WHERE kind='action' AND subject_id=? AND stage=?", ["done", "action", "operator_pending"])]));
  f.clock.advance(100);
  await assert.rejects(pending, (error: any) => error.info?.code === "STATE_CONFLICT");
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_observations")[0]!.n, 0);
  assert.equal(f.store.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]!.status, "rejected");
});
