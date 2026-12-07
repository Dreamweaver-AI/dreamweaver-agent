import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { canonicalJson, type Json, type NodeRPCRequest } from "../src/contract/index.js";
import { NodeService } from "../src/capacity/coordinator.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeRPC, nodesFixture, registration, seedRound } from "./fixtures/node.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

test("T19 drain fences a committed Action claim whose response is lost, without releasing an active Action", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const first = deferred<{ runID: string; actionID: string; attemptID: string }>(), releaseFirst = deferred<void>();
  const lost = deferred<{ requestID: string; assignment: any }>(), releaseReply = deferred<void>();
  let hold = false, held = false; const executed: string[] = [];
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body) as { method: string; params: { claimRequestID?: string } };
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text(); const value = JSON.parse(result);
      if (request.method === "claim" && hold && !held && value.ok && value.result.assignment?.action) {
        held = true; lost.resolve({ requestID: request.params.claimRequestID!, assignment: value.result.assignment }); await releaseReply.promise;
      }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { releaseFirst.resolve(); releaseReply.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const register = (node: ReturnType<typeof worker.createNode>, holdFirst: boolean) => {
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind !== "start" ? { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" } : { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }; } });
    node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
      executed.push(context.actionID); if (holdFirst && executed.length === 1) { first.resolve(context); await releaseFirst.promise; }
      return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
    } }, { create() { return {}; } });
  };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 } }); register(node, true); await node.start();
  const run1 = await client.client.submit({ requestKey: "t19-pending-first", agent: agentRef, input: null, config: null });
  const active = await first.promise; assert.equal(active.runID, run1.runID);
  hold = true;
  const run2 = await client.client.submit({ requestKey: "t19-pending-second", agent: agentRef, input: null, config: null });
  const pending = await lost.promise; assert.equal(pending.assignment.runID, run2.runID);
  const stop = await node.stop({ mode: "drain", timeoutMs: 100 });
  assert.equal(stop.stopped, false); assert.deepEqual(stop.remainingActionIDs, [active.actionID]);
  const leases = f.observer.query("SELECT subject_id,attempt_id,released FROM business_leases WHERE kind='action' AND subject_id IN (?,?)", [active.actionID, pending.assignment.actionID]);
  assert.equal(leases.find(row => row.subject_id === active.actionID)?.released, 0);
  assert.equal(leases.find(row => row.subject_id === pending.assignment.actionID)?.released, 1);
  assert.equal(f.observer.query("SELECT execute_dispatched FROM action_attempt_state WHERE attempt_id=?", [pending.assignment.attemptID])[0]?.execute_dispatched, 0);
  const worker2 = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const node2 = worker2.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } }); register(node2, false); await node2.start();
  await eventually(() => executed.includes(pending.assignment.actionID) || false, "unreceived Action reclaimed");
  assert.equal(executed.filter(id => id === pending.assignment.actionID).length, 1);
  const attempts = f.observer.query("SELECT id,number FROM business_attempts WHERE action_id=? ORDER BY number", [pending.assignment.actionID]);
  assert.equal(attempts[0]?.id, pending.assignment.attemptID); assert.equal(attempts.length, 2);
  t.diagnostic(JSON.stringify({ claimRequestID: pending.requestID, activeActionID: active.actionID, activeAttemptID: active.attemptID, runID: run2.runID, actionID: pending.assignment.actionID, oldAttemptID: pending.assignment.attemptID, newAttemptID: attempts[1]?.id, activeReleased: 0, pendingReleased: 1 }));
  releaseReply.resolve(); releaseFirst.resolve();
});

test("T19 interrupt expires an unreceived validation assignment without changing its round", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const lost = deferred<any>(), releaseReply = deferred<void>(); let held = false, validations = 0;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body); const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text(); const value = JSON.parse(result);
      if (request.method === "claim" && !held && value.ok && value.result.assignment?.payload) { held = true; lost.resolve({ requestID: request.params.claimRequestID, assignment: value.result.assignment }); await releaseReply.promise; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { releaseReply.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const round = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 30_000 });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() { validations++; }, validateOutput() {}, advance() { throw new Error("not reached"); } });
  await node.start(); const pending = await lost.promise;
  assert.equal(pending.assignment.jobID, round.jobID);
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 1_000 })).stopped, true);
  const before = f.observer.query("SELECT state,assignment_id,assignment_epoch,assignment_deadline_at,round_id FROM validation_jobs WHERE id=?", [round.jobID])[0]!;
  assert.equal(before.state, "assigned"); assert.equal(before.assignment_id, pending.assignment.assignmentID);
  assert.equal(before.assignment_deadline_at, f.clock.now()); assert.equal(before.round_id, round.roundID); assert.equal(validations, 0);
  const worker2 = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const node2 = worker2.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  node2.registerAgent({ ref: agentRef, validateInput() { validations++; }, validateOutput() {}, advance() { throw new Error("not reached"); } }); await node2.start();
  const accepted = await eventually(() => { const row = f.observer.query("SELECT state,assignment_id,assignment_epoch,round_id FROM validation_jobs WHERE id=?", [round.jobID])[0]; return row?.state === "accepted" ? row : false; }, "validation reassigned");
  assert.equal(accepted.round_id, round.roundID); assert.notEqual(accepted.assignment_id, pending.assignment.assignmentID); assert.equal(accepted.assignment_epoch, 2); assert.equal(validations, 1);
  t.diagnostic(JSON.stringify({ claimRequestID: pending.requestID, roundID: round.roundID, jobID: round.jobID, oldAssignment: pending.assignment.assignmentID, newAssignment: accepted.assignment_id, epoch: accepted.assignment_epoch }));
  releaseReply.resolve();
});

test("T19 a lost Driver claim releases its lease and makes the same frame claimable", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const lost = deferred<any>(), releaseReply = deferred<void>(), driven = deferred<string>(); let held = false, oldCalls = 0;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body); const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text(); const value = JSON.parse(result);
      if (request.method === "claim" && !held && value.ok && value.result.assignment?.driver) { held = true; lost.resolve({ requestID: request.params.claimRequestID, assignment: value.result.assignment }); await releaseReply.promise; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { releaseReply.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { oldCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "t19-pending-driver", agent: agentRef, input: null, config: null });
  const pending = await lost.promise; assert.equal(pending.assignment.runID, run.runID);
  assert.equal((await node.stop({ mode: "drain", timeoutMs: 1_000 })).stopped, true);
  const lease = f.observer.query("SELECT released,epoch FROM business_leases WHERE kind='run' AND subject_id=?", [run.runID])[0]!;
  const job = f.observer.query("SELECT assignment_id,assignment_epoch,assignment_deadline_at FROM driver_jobs WHERE id=?", [pending.assignment.jobID])[0]!;
  assert.equal(lease.released, 1); assert.equal(job.assignment_id, pending.assignment.assignmentID); assert.equal(job.assignment_deadline_at, f.clock.now()); assert.equal(oldCalls, 0);
  const worker2 = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const node2 = worker2.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  node2.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { driven.resolve(input.frameID); return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } }); await node2.start();
  assert.equal(await driven.promise, pending.assignment.jobID);
  const replaced = f.observer.query("SELECT assignment_id,assignment_epoch FROM driver_jobs WHERE id=?", [pending.assignment.jobID])[0]!;
  assert.notEqual(replaced.assignment_id, pending.assignment.assignmentID); assert.equal(replaced.assignment_epoch, pending.assignment.assignmentEpoch + 1);
  t.diagnostic(JSON.stringify({ claimRequestID: pending.requestID, runID: run.runID, frameID: pending.assignment.jobID, oldAssignmentID: pending.assignment.assignmentID, newAssignmentID: replaced.assignment_id, oldEpoch: lease.epoch }));
  releaseReply.resolve();
});

test("T19 a failed quiesce does not claim that a lost assignment was released", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const lost = deferred<any>(), releaseReply = deferred<void>(); let held = false, quiesceAttempts = 0;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body);
      if (request.method === "quiesce") { quiesceAttempts++; outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text(); const value = JSON.parse(result);
      if (request.method === "claim" && !held && value.ok && value.result.assignment?.payload) { held = true; lost.resolve(value.result.assignment); await releaseReply.promise; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { releaseReply.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const round = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 30_000 });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { throw new Error("not reached"); } }); await node.start();
  const assignment = await lost.promise;
  const stop = await node.stop({ mode: "drain", timeoutMs: 50 }); assert.equal(stop.stopped, false); assert(quiesceAttempts > 0);
  const job = f.observer.query("SELECT assignment_id,assignment_deadline_at FROM validation_jobs WHERE id=?", [round.jobID])[0]!;
  assert.equal(job.assignment_id, assignment.assignmentID); assert.equal(job.assignment_deadline_at, assignment.deadlineAt);
  assert((job.assignment_deadline_at as number) > f.clock.now());
  t.diagnostic(JSON.stringify({ roundID: round.roundID, jobID: round.jobID, assignmentID: assignment.assignmentID, deadlineAt: job.assignment_deadline_at, quiesceAttempts }));
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 1_000 })).stopped, false);
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 1_000 })).stopped, false);
  releaseReply.resolve();
});

test("T19 quiesce retries when a claim commits between receipt read and the write lock", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const reg = registration(); await nodeRPC(f.endpoint, worker.binding, "register", reg);
  const round = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 30_000 });
  const store = f.track(new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number, clock: f.clock }));
  const service = new NodeService(store, { clock: f.clock, sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const claimRequestID = "race-claim", operationID = `node.claim:${canonicalJson(["worker", reg.incarnation, claimRequestID])}`;
  const assignment = { jobID: round.jobID, roundID: round.roundID, payload: round.payload, assignmentID: "racing-assignment", assignmentEpoch: 1,
    nodeID: reg.nodeID, incarnation: reg.incarnation, deadlineAt: f.clock.now() + 20_000, roundDeadlineAt: round.deadlineAt };
  const getCommit = store.getCommit.bind(store); let injected = false;
  store.getCommit = id => {
    const read = getCommit(id);
    if (id === operationID && !read && !injected) {
      injected = true;
      // Simulate the competing claim acquiring the write lock immediately
      // after this quiesce read and before its own commit begins.
      store.commit({ operationID, kind: "validation.claimed", subjectID: reg.nodeID, request: { principalID: "worker", nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID },
        evidence: null, result: { assignment } as unknown as Json, writes: [{ sql: "UPDATE validation_jobs SET state=?,assignment_id=?,assignment_epoch=assignment_epoch+1,node_incarnation=?,assignment_deadline_at=? WHERE id=? AND state=? AND assignment_epoch=?",
          params: ["assigned", assignment.assignmentID, reg.incarnation, assignment.deadlineAt, round.jobID, "pending", 0], expectChanges: 1 }] });
    }
    return read;
  };
  const request = { protocolVersion: "harness/1", requestID: "race", binding: worker.binding, method: "quiesce", params: { nodeID: reg.nodeID, incarnation: reg.incarnation, pendingClaimRequestID: claimRequestID } } as NodeRPCRequest;
  assert.deepEqual(await service.handle(request, "worker"), { quiesced: true }); assert(injected);
  const job = f.observer.query("SELECT assignment_id,assignment_epoch,assignment_deadline_at FROM validation_jobs WHERE id=?", [round.jobID])[0]!;
  assert.equal(job.assignment_id, assignment.assignmentID); assert.equal(job.assignment_epoch, 1); assert.equal(job.assignment_deadline_at, f.clock.now());
  assert.equal(f.observer.query("SELECT enabled FROM node_claim_gates WHERE incarnation=?", [reg.incarnation])[0]?.enabled, 0);
  t.diagnostic(JSON.stringify({ claimRequestID, roundID: round.roundID, jobID: round.jobID, assignmentID: assignment.assignmentID, gate: 0, expiredAt: job.assignment_deadline_at }));
});

for (const stage of ["start", "finalize", "wake"] as const) {
  test(`T19 a lost ${stage} claim releases its original lease and reassigns the same job`, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
    const lost = deferred<any>(), releaseReply = deferred<void>(); let held = false;
    const proxy = createServer(async (incoming, outgoing) => {
      try {
        let body = ""; for await (const chunk of incoming) body += chunk;
        const request = JSON.parse(body); const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
        const result = await response.text(); const value = JSON.parse(result);
        if (request.method === "claim" && !held && value.ok && value.result.assignment?.[stage]) { held = true; lost.resolve({ requestID: request.params.claimRequestID, assignment: value.result.assignment }); await releaseReply.promise; }
        outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
      } catch { outgoing.destroy(); }
    });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    const address = proxy.address(); assert(address && typeof address !== "string");
    t.after(async () => { releaseReply.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
    const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const register = (node: ReturnType<typeof worker.createNode>) => {
      node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start" && stage === "wake"
        ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }
        : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
      node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
    };
    const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } }); register(node); await node.start();
    const run = await client.client.submit({ requestKey: `t19-pending-${stage}`, agent: agentRef, input: null, config: null });
    const pending = await lost.promise; assert.equal(pending.assignment.runID, run.runID);
    assert.equal((await node.stop({ mode: "drain", timeoutMs: 1_000 })).stopped, true);
    const lease = f.observer.query("SELECT released,epoch FROM business_leases WHERE kind='run' AND subject_id=?", [run.runID])[0]!; assert.equal(lease.released, 1);
    const table = { start: "start_jobs", finalize: "finalize_jobs", wake: "wake_jobs" }[stage];
    const old = f.observer.query(`SELECT assignment_id,assignment_epoch FROM ${table} WHERE id=?`, [pending.assignment.jobID])[0]!;
    assert.equal(old.assignment_id, pending.assignment.assignmentID);
    const worker2 = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const node2 = worker2.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } }); register(node2); await node2.start();
    const replaced = await eventually(() => { const row = f.observer.query(`SELECT assignment_id,assignment_epoch FROM ${table} WHERE id=?`, [pending.assignment.jobID])[0]; return row && row.assignment_id !== old.assignment_id ? row : false; }, `${stage} reassigned`);
    assert.equal(replaced.assignment_epoch, pending.assignment.assignmentEpoch + 1);
    t.diagnostic(JSON.stringify({ stage, claimRequestID: pending.requestID, runID: run.runID, jobID: pending.assignment.jobID, oldAssignmentID: old.assignment_id, newAssignmentID: replaced.assignment_id, oldEpoch: lease.epoch }));
    releaseReply.resolve();
  });
}
