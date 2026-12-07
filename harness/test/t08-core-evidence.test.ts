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
    write("INSERT INTO node_sessions (incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES (?,?,?,?,?,?,?)", ["inc", "node", "worker", "online", 10000, 1000, { json: { policies: [] } }])]));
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

for (const mode of ["valid", "missing-wait-event", "missing-action-event", "preparation-mismatch", "validation-mismatch"] as const) {
  test(`T08 suspend unknown resolves only against complete preparation and event evidence: ${mode}`, async t => {
    const f = fixture(); t.after(() => f.close());
    const originalCommit = f.store.commit.bind(f.store), originalQuery = f.store.query.bind(f.store), originalProof = f.store.getCommit.bind(f.store);
    originalCommit(batch("capacity-catalog", [write("INSERT INTO definition_catalog(kind,id,version,registered_at) VALUES (?,?,?,?)", ["capacity", "echo", "1", 1000])]));
    let operationID = "";
    t.mock.method(f.store, "commit", (input: CommitBatch) => {
      if (input.kind !== "core.suspend") return originalCommit(input);
      operationID = input.operationID;
      originalCommit(input);
      throw harnessError("INTERNAL_ERROR", "injected unknown", { operationID }, "uncertain");
    });
    t.mock.method(f.store, "query", (sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) => {
      const rows = originalQuery(sql, params);
      if (!operationID) return rows;
      if (mode === "missing-wait-event" && sql === "SELECT data_json FROM history WHERE subject_id=? AND type=?" && params[1] === "wait.created") return [];
      if (mode === "missing-action-event" && sql === "SELECT data_json FROM history WHERE subject_id=? AND type=?" && params[1] === "action.accepted") return [];
      if (mode === "preparation-mismatch" && sql === "SELECT * FROM dispatch_preparations WHERE frame_id=? AND round_id=?") return rows.map(row => ({ ...row, generation: Number(row.generation) + 1 }));
      if (mode === "validation-mismatch" && sql === "SELECT state,assignment_id,assignment_epoch,payload_json,report_json,round_id FROM validation_jobs WHERE id=?") return rows.map(row => ({ ...row, report_json: '{"issue":null,"valid":false}' }));
      return rows;
    });
    f.service.start();
    await acceptStart(f);
    const driver = await eventually(() => originalQuery("SELECT * FROM driver_jobs WHERE run_id=?", ["run"])[0], "driver job");
    const decision = { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: { id: "echo", version: "1" }, input: "input", config: null }], wait: { all: ["one"] } };
    const leases = await acceptDriver(f, driver, decision);
    const validation = await eventually(() => originalQuery("SELECT * FROM validation_jobs WHERE state=?", ["pending"])[0], "admission validation");
    originalCommit(batch("admission-fixture", [write("UPDATE validation_jobs SET state=?,assignment_id=?,assignment_epoch=?,node_incarnation=?,assignment_deadline_at=?,report_json=? WHERE id=? AND state=?", ["accepted", "validation", 1, "inc", 1500, { json: { valid: true, issue: null } }, validation.id as string, "pending"])]));
    await acceptFinalization(f, leases);
    await eventually(() => operationID !== "", "suspend unknown injected");
    await eventually(() => mode === "valid" ? f.service.inspectCore("run").lifecycle === null : f.service.inspectCore("run").quarantined, "unknown resolution inspected");
    assert(originalProof(operationID));
    assert.equal(f.service.inspectCore("run").quarantined, mode !== "valid");
    assert.equal(f.service.inspectCore("run").lifecycle, mode === "valid" ? null : "started");
    assert.equal(originalQuery("SELECT * FROM actions WHERE run_id=?", ["run"]).length, 1);
    assert.equal(originalQuery("SELECT * FROM history WHERE type=? AND subject_id=?", ["wait.created", "run"]).length, 1);
  });
}

