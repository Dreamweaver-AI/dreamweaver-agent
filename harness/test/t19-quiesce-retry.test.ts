import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually, nodeRPC, nodesFixture, seedRound } from "./fixtures/node.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

for (const { failure, mode } of [{ failure: "rejected", mode: "interrupt" }, { failure: "lost-response", mode: "interrupt" }, { failure: "rejected", mode: "drain" }] as const) {
  test(`T19 repeats ${mode} with the exact quiesce after ${failure} without unregistering early`, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
    const lostClaim = deferred<{ params: any; assignment: any }>(), releaseClaim = deferred<void>();
    const retryEntered = deferred<void>(), releaseRetry = deferred<void>();
    const quiesceParams: any[] = []; let held = false, unregisters = 0;
    const proxy = createServer(async (incoming, outgoing) => {
      try {
        let body = ""; for await (const chunk of incoming) body += chunk;
        const request = JSON.parse(body);
        if (request.method === "unregister") unregisters++;
        if (request.method === "quiesce") {
          quiesceParams.push(request.params);
          if (quiesceParams.length === 1 && failure === "rejected") {
            outgoing.writeHead(403, { "content-type": "application/json" });
            outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: request.requestID, binding: request.binding, ok: false,
              error: { code: "FORBIDDEN", message: "injected rejection", disposition: "rejected", details: null, retryAfterMs: null } }));
            return;
          }
        }
        const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
        const result = await response.text(); const value = JSON.parse(result);
        if (request.method === "claim" && !held && value.ok && value.result.assignment?.payload) {
          held = true; lostClaim.resolve({ params: request.params, assignment: value.result.assignment }); await releaseClaim.promise;
        }
        if (request.method === "quiesce" && quiesceParams.length === 1 && failure === "lost-response") {
          assert.equal(value.ok, true); outgoing.destroy(); return;
        }
        if (request.method === "quiesce" && quiesceParams.length === 2) { retryEntered.resolve(); await releaseRetry.promise; }
        outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
      } catch { outgoing.destroy(); }
    });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    const address = proxy.address(); assert(address && typeof address !== "string");
    t.after(async () => { releaseClaim.resolve(); releaseRetry.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
    const round = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 30_000 });
    const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
    const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    let oldValidations = 0;
    node.registerAgent({ ref: agentRef, validateInput() { oldValidations++; }, validateOutput() {}, advance() { throw new Error("not reached"); } }); await node.start();
    const original = await lostClaim.promise;
    assert.equal(original.assignment.jobID, round.jobID);
    const first = await node.stop({ mode, timeoutMs: 1_000 });
    assert.equal(first.stopped, false); assert.equal(unregisters, 0); assert.equal(quiesceParams.length, 1);
    assert.equal(quiesceParams[0].pendingClaimRequestID, original.params.claimRequestID);
    const firstJob = f.observer.query("SELECT state,assignment_id,assignment_deadline_at FROM validation_jobs WHERE id=?", [round.jobID])[0]!;
    assert.equal(firstJob.assignment_id, original.assignment.assignmentID);
    assert.equal(firstJob.assignment_deadline_at, failure === "rejected" ? original.assignment.deadlineAt : f.clock.now());
    const stopping1 = node.stop({ mode, timeoutMs: 1_000 });
    const stopping2 = node.stop({ mode, timeoutMs: 1_000 });
    await retryEntered.promise;
    assert.equal(quiesceParams.length, 2); assert.deepEqual(quiesceParams[1], quiesceParams[0]); assert.equal(unregisters, 0);
    releaseRetry.resolve();
    assert.equal((await stopping1).stopped, true); assert.equal((await stopping2).stopped, true);
    const job = f.observer.query("SELECT state,assignment_id,assignment_epoch,assignment_deadline_at FROM validation_jobs WHERE id=?", [round.jobID])[0]!;
    assert.equal(job.assignment_id, original.assignment.assignmentID); assert.equal(job.assignment_epoch, original.assignment.assignmentEpoch); assert.equal(job.assignment_deadline_at, f.clock.now());
    assert.equal(unregisters, 1); assert.equal(oldValidations, 0);
    await assert.rejects(nodeRPC(f.endpoint, worker.binding, "claim", original.params), error => error instanceof HarnessError && error.info.code === "EXECUTION_FENCED");
    const worker2 = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const node2 = worker2.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    node2.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { throw new Error("not reached"); } }); await node2.start();
    const accepted = await eventually(() => { const row = f.observer.query("SELECT state,assignment_id,assignment_epoch,round_id FROM validation_jobs WHERE id=?", [round.jobID])[0]; return row?.state === "accepted" ? row : false; }, "original job reassigned");
    assert.equal(accepted.round_id, round.roundID); assert.notEqual(accepted.assignment_id, original.assignment.assignmentID); assert.equal(accepted.assignment_epoch, 2);
    t.diagnostic(JSON.stringify({ failure, mode, claimRequestID: original.params.claimRequestID, roundID: round.roundID, jobID: round.jobID,
      oldAssignmentID: original.assignment.assignmentID, newAssignmentID: accepted.assignment_id, quiesceAttempts: quiesceParams.length, unregisters }));
    releaseClaim.resolve();
  });
}

test("T19 fatal claim replay failure keeps the original pending claim for quiesce", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const captured = deferred<{ params: any; assignment: any }>(), quiesced = deferred<any>();
  let attempts = 0;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body);
      if (request.method === "claim" && ++attempts === 2) {
        outgoing.writeHead(403, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: request.requestID, binding: request.binding, ok: false,
          error: { code: "FORBIDDEN", message: "injected claim rejection", disposition: "rejected", details: null, retryAfterMs: null } })); return;
      }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text(); const value = JSON.parse(result);
      if (request.method === "claim" && attempts === 1 && value.ok && value.result.assignment?.payload) {
        captured.resolve({ params: request.params, assignment: value.result.assignment }); outgoing.destroy(); return;
      }
      if (request.method === "quiesce") quiesced.resolve(request.params);
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const round = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 30_000 });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() { throw new Error("unreceived claim"); }, validateOutput() {}, advance() { throw new Error("not reached"); } }); await node.start();
  const claim = await captured.promise, params = await quiesced.promise;
  assert.equal(params.pendingClaimRequestID, claim.params.claimRequestID);
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 1_000 })).stopped, true);
  const job = f.observer.query("SELECT assignment_id,assignment_deadline_at FROM validation_jobs WHERE id=?", [round.jobID])[0]!;
  assert.equal(job.assignment_id, claim.assignment.assignmentID); assert.equal(job.assignment_deadline_at, f.clock.now());
  t.diagnostic(JSON.stringify({ claimRequestID: claim.params.claimRequestID, roundID: round.roundID, jobID: round.jobID, assignmentID: claim.assignment.assignmentID, attempts }));
});

test("T19 Session.close retains an unconfirmed claim when quiesce cannot connect", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const captured = deferred<any>(), releaseClaim = deferred<void>(); let held = false, unregisters = 0;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body);
      if (request.method === "unregister") unregisters++;
      if (request.method === "quiesce") { outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text(); const value = JSON.parse(result);
      if (request.method === "claim" && !held && value.ok && value.result.assignment?.payload) { held = true; captured.resolve(value.result.assignment); await releaseClaim.promise; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { releaseClaim.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const round = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 30_000 });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { throw new Error("not reached"); } }); await node.start();
  const assignment = await captured.promise;
  const report = await worker.close({ timeoutMs: 1_000 }); assert.equal(report.stopped, false); assert.deepEqual(await worker.close(), report); assert.equal(unregisters, 0);
  const job = f.observer.query("SELECT assignment_id,assignment_deadline_at FROM validation_jobs WHERE id=?", [round.jobID])[0]!;
  assert.equal(job.assignment_id, assignment.assignmentID); assert.equal(job.assignment_deadline_at, assignment.deadlineAt); assert((job.assignment_deadline_at as number) > f.clock.now());
  t.diagnostic(JSON.stringify({ roundID: round.roundID, jobID: round.jobID, assignmentID: assignment.assignmentID, deadlineAt: job.assignment_deadline_at, report }));
  releaseClaim.resolve();
});
