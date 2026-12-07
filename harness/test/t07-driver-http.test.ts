import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T07 real node replays a Driver claim whose HTTP response was lost", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  let unblock!: () => void;
  const held = new Promise<void>(resolve => { unblock = resolve; });
  let driverCalls = 0;
  const claims: { request: any; response: any }[] = [];
  let dropped = false;
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const responseBody = await response.text(), decoded = JSON.parse(responseBody);
      if (request.method === "claim" && decoded.result?.assignment?.driver) {
        claims.push({ request, response: decoded });
        if (!dropped) { dropped = true; outgoing.destroy(); return; }
      }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(responseBody);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance({ run }) { driverCalls++; await held; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "lost-driver-claim", agent: agentRef, input: "input", config: null });
    await eventually(() => claims.length >= 2 && driverCalls === 1, "same Driver claim replayed and invoked once");
    assert.equal(claims[0]!.request.params.claimRequestID, claims[1]!.request.params.claimRequestID);
    assert.deepEqual(claims[0]!.response.result, claims[1]!.response.result);
    const assignment = claims[0]!.response.result.assignment;
    assert.equal(assignment.runID, receipt.runID);
    assert.equal(assignment.lease.subjectID, receipt.runID);
    assert.equal(assignment.lease.kind, "run");
    assert.equal(assignment.lease.attemptID, null);
    assert.equal(JSON.stringify(assignment).includes("coordinatorEpoch"), false);
    const leases = f.observer.query("SELECT * FROM business_leases WHERE kind=? AND subject_id=?", ["run", receipt.runID]);
    assert.equal(leases.length, 1);
    assert.equal(leases[0]!.epoch, assignment.lease.epoch);
    assert.equal(leases[0]!.expires_at, assignment.lease.expiresAt);
    assert.equal(f.observer.query("SELECT * FROM business_attempts").length, 0);
  } finally { unblock(); }
});

test("T07 lost renewal responses cannot extend local lifetime or send a late Driver report after reconnection", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let blockRenewals = true, lostRenewals = 0, driverReports = 0, calls = 0, ttlMs = 0;
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "report" && request.params.assignment?.driver) driverReports++;
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text(), decoded = JSON.parse(text);
      if (request.method === "claim" && decoded.result?.assignment?.driver) ttlMs = decoded.result.assignment.leaseTTLms;
      if (request.method === "renewLease" && blockRenewals) { lostRenewals++; outgoing.destroy(); return; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance({ run }) { calls++; await held; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "lost-renewal", agent: agentRef, input: "held", config: null });
    await eventually(() => calls === 1 && lostRenewals > 0 && ttlMs > 0, "Driver and lost renewal response");
    // The proxy forwarded the renewals to the coordinator, then dropped their
    // responses. Wait beyond the original conservative local window.
    await new Promise(resolve => setTimeout(resolve, ttlMs + 50));
    release();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(driverReports, 0);
    blockRenewals = false;
    await new Promise(resolve => setTimeout(resolve, ttlMs + 50));
    assert.equal(driverReports, 0);
    assert.equal(calls, 1);
    assert.equal(f.observer.query("SELECT state FROM driver_jobs WHERE run_id=?", [receipt.runID])[0]!.state, "assigned");
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID]).length, 0);
  } finally { release(); blockRenewals = false; }
});

test("T07 lost Driver report response revalidates the original grant before replaying the report", { timeout: 15000 }, async t => {
  // Leave time for the explicit verification barrier even under a loaded test runner.
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>(resolve => { releaseVerify = resolve; });
  let verificationSeen = false, blockCandidate = true, calls = 0;
  const reports: any[] = [];
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (blockCandidate && batch.kind === "run.candidate") throw harnessError("REVISION_CONFLICT", "test report replay barrier");
    return originalCommit.call(this, batch);
  });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "verifyLease") { verificationSeen = true; await verifyGate; }
      if (request.method === "report" && request.params.assignment?.driver) reports.push(request.params);
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text();
      if (request.method === "report" && request.params.assignment?.driver && reports.length === 1 && JSON.parse(text).ok) { outgoing.destroy(); return; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { calls++; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "lost-report-response", agent: agentRef, input: "fixed", config: null });
    await eventually(() => verificationSeen && reports.length === 1, "lease revalidation before report retry");
    assert.equal(f.observer.query("SELECT state FROM driver_jobs WHERE run_id=?", [receipt.runID])[0]!.state, "accepted");
    assert.equal(reports.length, 1);
    releaseVerify();
    await eventually(() => reports.length === 2, "original Driver report replayed");
    assert.deepEqual(reports[1], reports[0]);
    assert.equal(calls, 1);
    blockCandidate = false;
    await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID])[0], "completion after report replay");
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["driver.reported", reports[0].assignment.jobID]).length, 1);
  } finally { releaseVerify(); blockCandidate = false; }
});

test("T07 accepted Driver report survives expired owner before candidate commit", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  let blockCandidate = true, failures = 0, blockFirstClaims = false, oldCalls = 0, newCalls = 0;
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (blockCandidate && batch.kind === "run.candidate") { failures++; throw harnessError("REVISION_CONFLICT", "test candidate barrier"); }
    return originalCommit.call(this, batch);
  });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (blockFirstClaims && request.method === "claim") { outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text();
      if (request.method === "report" && request.params.assignment?.driver && JSON.parse(text).ok) blockFirstClaims = true;
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const workerA = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const workerB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const nodeA = workerA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const nodeB = workerB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  nodeA.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { oldCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  nodeB.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { newCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  try {
    await nodeA.start();
    const receipt = await client.client.submit({ requestKey: "candidate-reclaim", agent: agentRef, input: "fixed", config: null });
    const old = await eventually(() => {
      const job = f.observer.query("SELECT * FROM driver_jobs WHERE run_id=? AND state=?", [receipt.runID, "accepted"])[0];
      return job && failures > 0 ? job : false;
    }, "accepted report held before candidate");
    const originalReport = old.report_json, originalGrant = JSON.parse(old.grant_json as string);
    assert.equal(f.observer.query("SELECT * FROM frame_candidates WHERE frame_id=?", [old.id as string]).length, 0);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID]).length, 0);
    f.clock.advance(originalGrant.expiresAt - f.clock.now());
    blockCandidate = false;
    await nodeB.start();
    await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID])[0], "completion under replacement qualification");
    const after = f.observer.query("SELECT * FROM driver_jobs WHERE id=?", [old.id as string])[0]!;
    const finalization = f.observer.query("SELECT * FROM finalize_jobs WHERE id=?", [old.id as string])[0]!;
    const replacement = JSON.parse(finalization.grant_json as string);
    assert.equal(after.report_json, originalReport);
    assert.equal(replacement.nodeID, "node-b"); assert(replacement.epoch > originalGrant.epoch);
    assert.equal(oldCalls, 1); assert.equal(newCalls, 0);
    const run = await client.client.getRun({ runID: receipt.runID });
    assert.equal(run.frameCount, 1); assert.deepEqual(run.outcome, { kind: "succeeded", value: "fixed" });
    assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type IN ('core.suspend','core.resume') AND subject_id=?", [receipt.runID]).length, 0);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID]).length, 1);
  } finally { blockCandidate = false; }
});

test("T07 expired Driver owner cannot report after a second node takes over", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  let releaseOld!: () => void, releaseNew!: () => void;
  const oldHeld = new Promise<void>(resolve => { releaseOld = resolve; });
  const newHeld = new Promise<void>(resolve => { releaseNew = resolve; });
  let firstClaim: any, firstBinding: any, oldCalls = 0, newCalls = 0;
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text(), decoded = JSON.parse(text);
      if (request.method === "claim" && decoded.result?.assignment?.driver && !firstClaim) {
        firstClaim = decoded.result.assignment; firstBinding = request.binding;
      }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const firstWorker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const secondWorker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const first = firstWorker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const second = secondWorker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  first.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance({ run }) { oldCalls++; await oldHeld; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  second.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance({ run }) { newCalls++; await newHeld; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  try {
    await first.start();
    const receipt = await client.client.submit({ requestKey: "driver-takeover", agent: agentRef, input: "input", config: null });
    await eventually(() => firstClaim && oldCalls === 1, "old Driver active");
    const before = f.observer.query("SELECT core_json,frame_count FROM runs WHERE id=?", [receipt.runID])[0]!;
    const frameBefore = f.observer.query("SELECT id,input_json FROM frames WHERE run_id=?", [receipt.runID])[0]!;
    f.clock.advance(firstClaim.lease.expiresAt - f.clock.now());
    await second.start();
    await eventually(() => newCalls === 1, "replacement Driver active");
    const lease = f.observer.query("SELECT * FROM business_leases WHERE kind=? AND subject_id=?", ["run", receipt.runID])[0]!;
    assert.equal(lease.node_id, "node-b"); assert((lease.epoch as number) > firstClaim.lease.epoch);
    const after = f.observer.query("SELECT core_json,frame_count FROM runs WHERE id=?", [receipt.runID])[0]!;
    const frameAfter = f.observer.query("SELECT id,input_json FROM frames WHERE run_id=?", [receipt.runID])[0]!;
    assert.deepEqual(after, before);
    assert.deepEqual(frameAfter, frameBefore);
    assert.equal(after.frame_count, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE subject_id=? AND type IN ('core.suspend','core.resume')", [receipt.runID]).length, 0);
    const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify({ protocolVersion: "harness/1", requestID: randomUUID(), binding: firstBinding, method: "report", params: { nodeID: firstClaim.nodeID, incarnation: firstClaim.incarnation, assignment: firstClaim, grant: firstClaim.lease, conclusion: { ok: true, decision: { kind: "complete", outcome: { kind: "failed", error: { code: "OLD", message: "stale", details: null } }, remainingActions: "cancel" } } } }) });
    const rejected = await response.json() as { ok: boolean };
    assert.equal(rejected.ok, false);
    assert.equal(f.observer.query("SELECT state FROM frames WHERE run_id=?", [receipt.runID])[0]!.state, "open");
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID]).length, 0);
    releaseNew();
    await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID])[0], "current Driver completes");
    const run = await client.client.getRun({ runID: receipt.runID });
    assert.deepEqual(run.outcome, { kind: "succeeded", value: "input" });
    releaseOld();
    assert.equal(oldCalls, 1); assert.equal(newCalls, 1);
  } finally { releaseOld(); releaseNew(); }
});

test("T07 expired finalize acknowledgement cannot commit until a new owner reclaims the same frame", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  let blockComplete = true, failures = 0, blockFirstClaims = false, oldCalls = 0, newCalls = 0;
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (blockComplete && batch.kind === "core.complete") { failures++; throw harnessError("REVISION_CONFLICT", "test completion barrier"); }
    return originalCommit.call(this, batch);
  });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (blockFirstClaims && request.method === "claim") { outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text();
      if (request.method === "report" && request.params.assignment?.finalize && JSON.parse(text).ok) blockFirstClaims = true;
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const workerA = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const workerB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const nodeA = workerA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const nodeB = workerB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  nodeA.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { oldCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  nodeB.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { newCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  try {
    await nodeA.start();
    const receipt = await client.client.submit({ requestKey: "finalize-reclaim", agent: agentRef, input: "fixed", config: null });
    const ack = await eventually(() => {
      const row = f.observer.query("SELECT * FROM finalize_jobs WHERE run_id=? AND state=?", [receipt.runID, "accepted"])[0];
      return row && failures > 0 ? row : false;
    }, "finalization acknowledged before completion");
    const oldGrant = JSON.parse(ack.grant_json as string);
    const round = f.observer.query("SELECT * FROM prepare_rounds WHERE owner_kind=? AND owner_id=?", ["frame", ack.id as string])[0]!;
    assert.equal(round.state, "pending");
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID]).length, 0);
    f.clock.advance(oldGrant.expiresAt - f.clock.now());
    blockComplete = false;
    await nodeB.start();
    await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID])[0], "new finalization completed");
    const latest = f.observer.query("SELECT * FROM finalize_jobs WHERE id=?", [ack.id as string])[0]!;
    const newGrant = JSON.parse(latest.grant_json as string);
    assert.equal(newGrant.nodeID, "node-b"); assert(newGrant.epoch > oldGrant.epoch);
    assert.equal(f.observer.query("SELECT state FROM prepare_rounds WHERE id=?", [round.id as string])[0]!.state, "accepted");
    assert.equal(oldCalls, 1); assert.equal(newCalls, 0);
    const run = await client.client.getRun({ runID: receipt.runID });
    assert.equal(run.frameCount, 1); assert.deepEqual(run.outcome, { kind: "succeeded", value: "fixed" });
    assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID]).length, 1);
  } finally { blockComplete = false; }
});
