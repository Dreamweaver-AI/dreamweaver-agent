import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T07 expired initial start owner is replaced before Core.start and its late acknowledgement is rejected", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  let oldAck: any, oldCalls = 0, newCalls = 0;
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "report" && request.params.assignment?.start) { oldAck ??= request; outgoing.destroy(); return; }
      if (oldAck && request.method === "claim") { outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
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
  await nodeA.start();
  const receipt = await client.client.submit({ requestKey: "start-reclaim", agent: agentRef, input: "fixed", config: null });
  await eventually(() => oldAck || false, "old node start acknowledgement held by proxy");
  assert.equal(oldAck.params.assignment.runID, receipt.runID);
  assert.equal(oldCalls, 0);
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 0);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.start", receipt.runID]).length, 0);
  const oldGrant = oldAck.params.grant;
  f.clock.advance(oldGrant.expiresAt - f.clock.now());
  await nodeB.start();
  await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID])[0], "replacement starts and completes");
  const start = f.observer.query("SELECT * FROM start_jobs WHERE id=?", [receipt.runID])[0]!;
  const grant = JSON.parse(start.grant_json as string);
  assert.equal(grant.nodeID, "node-b"); assert(grant.epoch > oldGrant.epoch);
  const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify({ ...oldAck, requestID: randomUUID() }) });
  assert.equal((await response.json() as { ok: boolean }).ok, false);
  const run = await client.client.getRun({ runID: receipt.runID });
  assert.equal(run.frameCount, 1); assert.deepEqual(run.outcome, { kind: "succeeded", value: "fixed" });
  assert.equal(oldCalls, 0); assert.equal(newCalls, 1);
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.start", receipt.runID]).length, 1);
});

test("T07 lost start acknowledgement response revalidates and replays the same acknowledgement", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>(resolve => { releaseVerify = resolve; });
  let verificationSeen = false, blockStart = true, driverCalls = 0;
  const reports: any[] = [];
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (blockStart && batch.kind === "core.start") throw harnessError("REVISION_CONFLICT", "test start acknowledgement barrier");
    return originalCommit.call(this, batch);
  });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "verifyLease") { verificationSeen = true; await verifyGate; }
      if (request.method === "report" && request.params.assignment?.start) reports.push(request.params);
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text();
      if (request.method === "report" && request.params.assignment?.start && reports.length === 1 && JSON.parse(text).ok) { outgoing.destroy(); return; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { driverCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "lost-start-ack", agent: agentRef, input: "fixed", config: null });
    await eventually(() => verificationSeen && reports.length === 1, "start qualification verified before retry");
    assert.equal(f.observer.query("SELECT state FROM start_jobs WHERE id=?", [receipt.runID])[0]!.state, "accepted");
    assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 0);
    releaseVerify();
    await eventually(() => reports.length === 2, "start acknowledgement replayed");
    assert.deepEqual(reports[1], reports[0]);
    blockStart = false;
    await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID])[0], "completion after start replay");
    assert.equal(driverCalls, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.start", receipt.runID]).length, 1);
  } finally { releaseVerify(); blockStart = false; }
});

for (const when of ["before", "after"] as const) {
  test(`T07 start confirmation unknown ${when} commit keeps the original operation isolated`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t);
    const originalCommit = SQLiteStore.prototype.commit;
    let operationID = "", injections = 0, driverCalls = 0;
    t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
      if (batch.kind !== "core.start") return originalCommit.call(this, batch);
      injections++; operationID = batch.operationID;
      if (when === "after") originalCommit.call(this, batch);
      throw harnessError("INTERNAL_ERROR", "injected unknown start", { operationID }, "uncertain");
    });
    const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { driverCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
    await node.start();
    const receipt = await client.client.submit({ requestKey: `start-unknown-${when}`, agent: agentRef, input: "fixed", config: null });
    await eventually(() => injections === 1, "start commit uncertain");
    assert(operationID);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(injections, 1); assert.equal(driverCalls, 0);
    const proof = f.observer.getCommit(operationID);
    assert.equal(Boolean(proof), when === "after");
    assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, when === "after" ? 1 : 0);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.start", receipt.runID]).length, when === "after" ? 1 : 0);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID]).length, 0);
  });
}
