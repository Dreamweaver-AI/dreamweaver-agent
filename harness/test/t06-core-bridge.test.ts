import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { harnessError, type RunView } from "../src/contract/index.js";
import { createRunService } from "../src/execution/index.js";
import { SQLiteStore, readFrameInput, type CommitBatch } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";
import { eventually } from "./fixtures/node.js";
import { BusinessLeaseService } from "../src/execution/lease.js";

function fixture(frameCount = 0) {
  const directory = mkdtempSync(join(tmpdir(), "harness-t06-core-"));
  const store = new SQLiteStore(join(directory, "db.sqlite"), { clock: { now: () => 1000 } });
  // Internal budget fixture intentionally starts at the gate; no public mutation API is introduced.
  const run: RunView = { id: "run", rootID: "run", parentActionID: null, revision: 0, agent: { id: "echo", version: "1" }, input: "input", config: null, lifecycle: null,
    continuation: { entry: "start", state: null }, wait: null, outcome: null, cancelRequested: false, cancellation: null, blocked: null,
    limits: { maxDepth: 1, maxActions: 1, maxFrames: 1, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null }, rootActionCount: 0, frameCount, createdAt: 1000, updatedAt: 1000, completedAt: null };
  store.commit(batch("fixture", [write("INSERT INTO runs (id,principal_id,revision,frame_count,snapshot_json) VALUES (?,?,?,?,?)", [run.id,"alice",0,frameCount,{ json: run as never }]),
    write("INSERT INTO work_items (id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES (?,?,?,?,?,?,?,?)", ["work","run",run.id,"start",0,1000,{ json: { runID: run.id } },null]),
    write("INSERT INTO node_sessions (incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES (?,?,?,?,?,?,?)", ["inc", "node", "worker", "online", 10000, 1000, { json: {} }])]));
  const service = createRunService(store, { clock: { now: () => 1000 }, pollMs: 1, prepareTimeoutMs: 1000, retryAfterMs: 10, maxFrameBytes: 100000, maxValueBytes: 100000, maxResponseBytes: 4194304, authorizePrincipal() {}, authorizeWorker() {} });
  return { store, service, close() { service.close(); store.close(); rmSync(directory,{recursive:true,force:true}); } };
}

async function acceptStart(f: ReturnType<typeof fixture>) {
  await eventually(() => f.store.query("SELECT * FROM start_jobs WHERE id=? AND state=?", ["run", "pending"])[0], "start job");
  const leases = new BusinessLeaseService(f.store, { clock: { now: () => 1000 }, ttlMs: 8000 });
  const lease = leases.claim({ kind: "run", subjectID: "run", nodeID: "node", workerPrincipalID: "worker", incarnation: "inc", claimRequestID: "start" });
  assert(lease);
  const assignment = { start: true, jobID: "run", runID: "run", principalID: "alice", agent: { id: "echo", version: "1" }, assignmentID: "start", assignmentEpoch: 1, nodeID: "node", incarnation: "inc", deadlineAt: 9000, lease, leaseTTLms: 8000 };
  f.store.commit(batch("start-fixture", [write("UPDATE start_jobs SET state=?,assignment_id=?,assignment_epoch=?,node_incarnation=?,assignment_deadline_at=?,assignment_json=?,grant_json=?,lease_epoch=? WHERE id=? AND state=?", ["accepted", "start", 1, "inc", 9000, { json: assignment as never }, { json: lease as never }, lease.epoch, "run", "pending"])]));
}

/** Internal Core fault fixture: supply the same persisted work identities used by the node path. */
async function acceptDriver(f: ReturnType<typeof fixture>, job: Record<string, any>, decision: object) {
  const leases = new BusinessLeaseService(f.store, { clock: { now: () => 1000 }, ttlMs: 8000 });
  const lease = leases.claim({ kind: "run", subjectID: "run", nodeID: "node", workerPrincipalID: "worker", incarnation: "inc", claimRequestID: "driver" });
  assert(lease);
  const input = await readFrameInput(f.store, f.store.query("SELECT * FROM frames WHERE id=?", [job.id])[0]!);
  const assignment = { driver: true, jobID: job.id, runID: "run", principalID: "alice", input, assignmentID: "assignment", assignmentEpoch: 1, nodeID: "node", incarnation: "inc", deadlineAt: 9000, lease, leaseTTLms: 8000 };
  f.store.commit(batch("driver-fixture", [write("UPDATE driver_jobs SET state=?,assignment_id=?,assignment_epoch=?,node_incarnation=?,assignment_deadline_at=?,report_json=?,assignment_json=?,grant_json=? WHERE id=? AND state=?", ["accepted", "assignment", 1, "inc", 9000, { json: { ok: true, decision } as never }, { json: assignment }, { json: lease as never }, job.id, "pending"])]));
  return leases;
}

async function acceptFinalization(f: ReturnType<typeof fixture>, leases: BusinessLeaseService) {
  const job = await eventually(() => f.store.query("SELECT * FROM finalize_jobs WHERE run_id=? AND state=?", ["run", "pending"])[0], "finalize job");
  const lease = leases.claim({ kind: "run", subjectID: "run", nodeID: "node", workerPrincipalID: "worker", incarnation: "inc", claimRequestID: "finalize" });
  assert(lease);
  const input = await readFrameInput(f.store, f.store.query("SELECT * FROM frames WHERE id=?", [job.id as string])[0]!);
  const assignment = { finalize: true, jobID: job.id, runID: "run", principalID: "alice", input, assignmentID: "finalize", assignmentEpoch: 1, nodeID: "node", incarnation: "inc", deadlineAt: 9000, lease, leaseTTLms: 8000 };
  f.store.commit(batch("finalize-fixture", [write("UPDATE finalize_jobs SET state=?,assignment_id=?,assignment_epoch=?,node_incarnation=?,assignment_deadline_at=?,assignment_json=?,grant_json=? WHERE id=? AND state=?", ["accepted", "finalize", 1, "inc", 9000, { json: assignment as never }, { json: lease as never }, job.id as string, "pending"])]));
}

test("T06 internal maxFrames gate preserves the original Run without start or frame", async t => {
  const f = fixture(1); t.after(() => f.close()); f.service.start();
  const row = await eventually(() => { const value = f.store.query("SELECT snapshot_json FROM runs WHERE id=?", ["run"])[0]!; return JSON.parse(value.snapshot_json as string).blocked ? value : false; }, "budget blocked");
  const view = JSON.parse(row.snapshot_json as string);
  assert.equal(view.blocked.code, "LIMIT_EXCEEDED"); assert.equal(view.lifecycle, null); assert.equal(view.frameCount, 1);
  assert.equal(f.store.query("SELECT * FROM frames WHERE run_id=?", ["run"]).length, 0);
  assert.equal(f.store.query("SELECT * FROM history WHERE type=?", ["core.start"]).length, 0);
});

for (const mode of ["before", "after", "mismatch", "work-mismatch", "grant-mismatch"] as const) test(`T06 live Core resolves original unknown start only with matching evidence: ${mode}`, async t => {
  const f = fixture(); t.after(() => f.close());
  const originalCommit = f.store.commit.bind(f.store), originalProof = f.store.getCommit.bind(f.store);
  let operationID = "";
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (input.kind !== "core.start") return originalCommit(input);
    operationID = input.operationID;
    if (mode !== "before") originalCommit(input);
    throw harnessError("INTERNAL_ERROR", "Injected unknown", { operationID }, "uncertain");
  });
  if (mode === "mismatch") t.mock.method(f.store, "getCommit", (id: string) => { const p = originalProof(id); return p && { ...p, evidence: null }; });
  if (mode === "work-mismatch") {
    const originalQuery = f.store.query.bind(f.store);
    t.mock.method(f.store, "query", (sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) => {
      const rows = originalQuery(sql, params);
      return sql === "SELECT stage FROM work_items WHERE kind=? AND subject_id=?" ? rows.map(row => ({ ...row, stage: "blocked" })) : rows;
    });
  }
  if (mode === "grant-mismatch") {
    const originalQuery = f.store.query.bind(f.store);
    t.mock.method(f.store, "query", (sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) => {
      const rows = originalQuery(sql, params);
      return sql === "SELECT state,assignment_json,grant_json FROM start_jobs WHERE id=?" ? rows.map(row => ({ ...row, grant_json: "null" })) : rows;
    });
  }
  f.service.start();
  await acceptStart(f);
  await eventually(() => f.service.inspectCore("run").quarantined || false, "isolated Core");
  assert(operationID);
  assert.equal(f.service.inspectCore("run").lifecycle, mode === "after" ? "started" : null);
  assert.equal(f.service.canDrive("run"), false);
  assert.equal(Boolean(originalProof(operationID)), mode !== "before");
  assert.equal(f.store.query("SELECT * FROM frames WHERE run_id=?", ["run"]).length, mode === "before" ? 0 : 1);
});
for (const mode of ["before", "after", "mismatch", "business-mismatch", "grant-mismatch"] as const) test(`T06 live Core resolves original unknown complete only with matching evidence: ${mode}`, async t => {
  const f = fixture(); t.after(() => f.close());
  const originalCommit = f.store.commit.bind(f.store), originalProof = f.store.getCommit.bind(f.store);
  let operationID = "";
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (input.kind !== "core.complete") return originalCommit(input);
    operationID = input.operationID;
    if (mode !== "before") originalCommit(input);
    throw harnessError("INTERNAL_ERROR", "Injected unknown", { operationID }, "uncertain");
  });
  if (mode === "mismatch") t.mock.method(f.store, "getCommit", (id: string) => { const p = originalProof(id); return p && { ...p, evidence: null }; });
  if (mode === "business-mismatch") {
    const originalQuery = f.store.query.bind(f.store);
    t.mock.method(f.store, "query", (sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) => {
      const rows = originalQuery(sql, params);
      if (sql.includes("run.decision_committed")) return rows.map(row => row.type === "run.completed" ? { ...row, data_json: JSON.stringify({ frameID: "other", outcome: null, completedAt: 1000 }) } : row);
      return rows;
    });
  }
  if (mode === "grant-mismatch") {
    const originalQuery = f.store.query.bind(f.store);
    t.mock.method(f.store, "query", (sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) => {
      const rows = originalQuery(sql, params);
      return operationID && sql === "SELECT * FROM finalize_jobs WHERE id=?" ? rows.map(row => ({ ...row, grant_json: "null" })) : rows;
    });
  }
  f.service.start();
  await acceptStart(f);
  const job = await eventually(() => f.store.query("SELECT * FROM driver_jobs WHERE run_id=?", ["run"])[0], "driver job");
  const decision = { kind: "complete", outcome: { kind: "failed", error: { code: "BUSINESS", message: "fixed", details: null } }, remainingActions: "cancel" };
  const leases = await acceptDriver(f, job, decision);
  await acceptFinalization(f, leases);
  await eventually(() => f.service.inspectCore("run").quarantined || false, "isolated Core");
  assert(operationID);
  assert.equal(f.service.inspectCore("run").lifecycle, mode === "after" ? "completed" : "started");
  assert.equal(f.service.canDrive("run"), false);
  assert.equal(Boolean(originalProof(operationID)), mode !== "before");
  assert.equal(f.store.query("SELECT state FROM frames WHERE run_id=?", ["run"])[0]!.state, mode === "before" ? "open" : "committed");
});
for (const mode of ["valid", "validation-mismatch"] as const) test(`T06 successful unknown completion checks durable output validation: ${mode}`, async t => {
  const f = fixture(); t.after(() => f.close());
  const originalCommit = f.store.commit.bind(f.store), originalQuery = f.store.query.bind(f.store);
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (input.kind !== "core.complete") return originalCommit(input);
    originalCommit(input);
    throw harnessError("INTERNAL_ERROR", "Injected unknown", { operationID: input.operationID }, "uncertain");
  });
  if (mode === "validation-mismatch") t.mock.method(f.store, "query", (sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) => {
    const rows = originalQuery(sql, params);
    if (sql === "SELECT * FROM validation_jobs WHERE id=?") return rows.map(row => ({ ...row, report_json: '{"issue":null,"valid":false}' }));
    return rows;
  });
  f.service.start();
  await acceptStart(f);
  const driver = await eventually(() => originalQuery("SELECT * FROM driver_jobs WHERE run_id=?", ["run"])[0], "driver job");
  const decision = { kind: "complete", outcome: { kind: "succeeded", value: "input" }, remainingActions: "cancel" };
  const leases = await acceptDriver(f, driver, decision);
  const job = await eventually(() => originalQuery("SELECT * FROM validation_jobs WHERE state=?", ["pending"])[0], "output validation job");
  originalCommit(batch("validation-fixture", [write("UPDATE validation_jobs SET state=?,assignment_id=?,assignment_epoch=?,node_incarnation=?,assignment_deadline_at=?,report_json=? WHERE id=? AND state=?", ["accepted", "validation", 1, "inc", 1500, { json: { valid: true, issue: null } }, job.id as string, "pending"])]));
  await acceptFinalization(f, leases);
  await eventually(() => f.service.inspectCore("run").quarantined || false, "isolated Core");
  assert.equal(f.service.inspectCore("run").lifecycle, mode === "valid" ? "completed" : "started");
  assert.equal(f.service.canDrive("run"), false);
});
