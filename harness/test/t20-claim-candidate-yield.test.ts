import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { DatabaseSync } from "node:sqlite";
import { NodeService } from "../src/capacity/index.js";
import { harnessError, type Json, type NodeRPCRequest } from "../src/contract/index.js";
import { SQLiteStore, actionControlDigest, actionControlWrite, makeActionControl } from "../src/persistence/index.js";
import { nodeRPC, nodesFixture, payload, registration, seedRound, capacityRef } from "./fixtures/node.js";
import { action, run } from "./fixtures/connection.js";
import { batch, write } from "./fixtures/storage.js";

for (const missingEvidence of [false, true]) test(`Action claim scans in order with ${missingEvidence ? "missing" : "valid"} control evidence`, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const reg = { ...registration(), definitions: [{ kind: "capacity" as const, ref: capacityRef }] };
  await nodeRPC(f.endpoint, worker.binding, "register", reg);
  const epoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  const store = f.track(new SQLiteStore(f.databasePath, { coordinatorEpoch: epoch, clock: f.clock }));
  const parent = run("claim-parent");
  store.commit(batch("claim-parent-seed", [write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json) VALUES(?,?,?,?,?)",
    [parent.id, "alice", parent.revision, parent.frameCount, { json: parent as unknown as Json }])]));
  for (const [id, availableAt] of [["a", 2], ["b", 1], ["c", 2]] as const) {
    const view = { ...action(), id, runID: parent.id, blocked: null, request: { ...action().request, key: id }, original: { ...action().original, key: id } };
    store.commit(batch(`claim-action:${id}`, [
      write("INSERT INTO actions(id,run_id,action_key,revision,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?)",
        [id, parent.id, id, view.revision, { json: view.request as unknown as Json }, null, { json: view as unknown as Json }]),
      write("INSERT INTO work_items(id,kind,subject_id,stage,available_at,payload_json) VALUES(?,?,?,?,?,?)", [`work-${id}`, "action", id, "running", availableAt, { json: null }]),
    ]));
    const control = makeActionControl(view), operationID = `control:${id}`;
    store.commit({ operationID, kind: "report.observed", subjectID: id, request: { actionControlDigest: actionControlDigest(control) },
      writes: [actionControlWrite(operationID, control)], evidence: null, result: null });
  }
  if (missingEvidence) {
    const corrupt = new DatabaseSync(f.databasePath);
    try {
      corrupt.exec("BEGIN IMMEDIATE; DROP TRIGGER history_no_update");
      corrupt.prepare("UPDATE history SET request_json=json_remove(request_json,'$.actionControlDigest') WHERE operation_id=?").run("control:a");
      corrupt.exec("CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END; COMMIT");
    } finally { corrupt.close(); }
  }
  const seen: string[] = [], pageSizes: number[] = [], originalQuery = store.query.bind(store);
  store.query = (sql, params) => { const rows = originalQuery(sql, params); if (sql.includes("FROM work_items w JOIN actions a")) pageSizes.push(rows.length); return rows; };
  const leases = { prepareClaim: (request: { subjectID: string }) => { seen.push(request.subjectID); return { grant: null, writes: [], validBefore: 0 }; } };
  const service = new NodeService(store, f.node, undefined, undefined, undefined, leases as never, {} as never);
  const claim = { protocolVersion: "harness/1", requestID: "action-claim", binding: worker.binding, method: "claim", params: { nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID: "action-pages", runAvailable: false } } as NodeRPCRequest;
  if (missingEvidence) {
    await assert.rejects(Promise.resolve(service.handle(claim, "worker")), (error: unknown) => (error as { info?: { code?: string } }).info?.code === "INTERNAL_ERROR");
    assert.deepEqual(seen, ["b"]);
  } else {
    assert.deepEqual(await service.handle(claim, "worker"), { assignment: null });
    assert.deepEqual(seen, ["b", "a", "c"]);
    assert.deepEqual(pageSizes, [1, 1, 1, 0]);
  }
});

test("claim loads one large candidate at a time and concurrent identical requests replay the same receipt", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const reg = registration(); await nodeRPC(f.endpoint, worker.binding, "register", reg);
  for (const [jobID, principalID] of [["a", "denied"], ["b", "denied"], ["c", "alice"]] as const)
    seedRound(f.databasePath, f.observer, f.clock.now(), { jobID, roundID: `round-${jobID}`, timeoutMs: 30000,
      payload: payload({ principalID, value: "x".repeat(200_000) }) });
  const store = f.track(new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number, clock: f.clock }));
  const originalQuery = store.query.bind(store); let maximumRows = 0, observedPages = 0;
  store.query = (sql, params) => { const rows = originalQuery(sql, params); if (sql.includes("FROM validation_jobs j") && sql.includes("JOIN prepare_rounds r")) { maximumRows = Math.max(maximumRows, rows.length); observedPages++; } return rows; };
  const service = new NodeService(store, f.node, candidate => { if (candidate.principalID === "denied") throw harnessError("FORBIDDEN", "subject denied"); });
  let workerChecks = 0;
  const request = { protocolVersion: "harness/1", requestID: "claim", binding: worker.binding, method: "claim", params: { nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID: "same-claim", runAvailable: false, actionAvailable: false } } as NodeRPCRequest;
  const [one, two] = await Promise.all([service.handle(request, "worker", () => workerChecks++), service.handle(request, "worker", () => workerChecks++)]);
  assert.deepEqual(one, two);
  const assignment = (one as { assignment: { jobID: string; assignmentID: string; payload: { value: string } } }).assignment;
  assert.equal(assignment.jobID, "c"); assert.equal(assignment.payload.value.length, 200_000);
  assert.equal(maximumRows, 1); assert(observedPages >= 3); assert(workerChecks >= 4);
  const rows = f.observer.query("SELECT id,state,assignment_id,assignment_epoch FROM validation_jobs ORDER BY id");
  assert.deepEqual(rows.map(row => [row.id, row.state, row.assignment_epoch]), [["a", "pending", 0], ["b", "pending", 0], ["c", "assigned", 1]]);
  assert.equal(rows[2]!.assignment_id, assignment.assignmentID);
  assert.equal(f.observer.query("SELECT COUNT(*) n FROM history WHERE type='validation.claimed' AND subject_id=?", [reg.nodeID])[0]!.n, 1);
});

test("quiesce wins during the candidate yield before another job can be assigned", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const reg = registration(); await nodeRPC(f.endpoint, worker.binding, "register", reg);
  seedRound(f.databasePath, f.observer, f.clock.now(), { jobID: "a", roundID: "round-a", timeoutMs: 30000, payload: payload({ principalID: "denied" }) });
  seedRound(f.databasePath, f.observer, f.clock.now(), { jobID: "b", roundID: "round-b", timeoutMs: 30000 });
  const epoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  const store = f.track(new SQLiteStore(f.databasePath, { coordinatorEpoch: epoch, clock: f.clock }));
  const service = new NodeService(store, f.node, candidate => { if (candidate.principalID === "denied") throw harnessError("FORBIDDEN", "subject denied"); });
  const claim = { protocolVersion: "harness/1", requestID: "claim", binding: worker.binding, method: "claim", params: { nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID: "quiesce-race", runAvailable: false, actionAvailable: false } } as NodeRPCRequest;
  const stop = { protocolVersion: "harness/1", requestID: "stop", binding: worker.binding, method: "quiesce", params: { nodeID: reg.nodeID, incarnation: reg.incarnation, pendingClaimRequestID: "quiesce-race" } } as NodeRPCRequest;
  const originalQuery = store.query.bind(store); let queued = false, stopped: Promise<unknown> | undefined;
  store.query = (sql, params) => { const rows = originalQuery(sql, params);
    if (!queued && sql.includes("FROM validation_jobs j") && rows[0]?.id === "a") { queued = true; setImmediate(() => { stopped = Promise.resolve(service.handle(stop, "worker")); }); }
    return rows; };
  await assert.rejects(Promise.resolve(service.handle(claim, "worker")), (error: unknown) => !!error && typeof error === "object" && "info" in error && (error.info as { code?: string }).code === "NODE_STATE_INVALID");
  assert.deepEqual(await stopped, { quiesced: true });
  assert.equal(f.observer.query("SELECT enabled FROM node_claim_gates WHERE incarnation=?", [reg.incarnation])[0]!.enabled, 0);
  assert.deepEqual(f.observer.query("SELECT id,state,assignment_epoch FROM validation_jobs ORDER BY id").map(row => [row.id, row.state, row.assignment_epoch]), [["a", "pending", 0], ["b", "pending", 0]]);
});

for (const race of ["deadline", "permission"] as const) test(`claim rechecks ${race} after yielding between candidates`, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const reg = registration(); await nodeRPC(f.endpoint, worker.binding, "register", reg);
  seedRound(f.databasePath, f.observer, f.clock.now(), { jobID: "a", roundID: "round-a", timeoutMs: 30000, payload: payload({ principalID: "denied" }) });
  seedRound(f.databasePath, f.observer, f.clock.now(), { jobID: "b", roundID: "round-b", timeoutMs: 30000 });
  const store = f.track(new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number, clock: f.clock }));
  const service = new NodeService(store, f.node, candidate => { if (candidate.principalID === "denied") throw harnessError("FORBIDDEN", "subject denied"); });
  const claim = { protocolVersion: "harness/1", requestID: "claim", binding: worker.binding, method: "claim", params: { nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID: `${race}-race`, runAvailable: false, actionAvailable: false } } as NodeRPCRequest;
  let permitted = true, queued = false; const originalQuery = store.query.bind(store);
  store.query = (sql, params) => { const rows = originalQuery(sql, params);
    if (!queued && sql.includes("FROM validation_jobs j") && rows[0]?.id === "a") { queued = true; setImmediate(() => { if (race === "deadline") f.clock.advance(30000); else permitted = false; }); }
    return rows; };
  const pending = Promise.resolve(service.handle(claim, "worker", () => { if (!permitted) throw harnessError("FORBIDDEN", "worker revoked"); }));
  if (race === "permission") await assert.rejects(pending, (error: unknown) => !!error && typeof error === "object" && "info" in error && (error.info as { code?: string }).code === "FORBIDDEN");
  else assert.deepEqual(await pending, { assignment: null });
  assert.deepEqual(f.observer.query("SELECT id,state,assignment_epoch FROM validation_jobs ORDER BY id").map(row => [row.id, row.state, row.assignment_epoch]), [["a", "pending", 0], ["b", "pending", 0]]);
});
