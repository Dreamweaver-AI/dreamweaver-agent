import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { NODE_PROTOCOL_CAPABILITY, NODE_PROTOCOL_HEADER } from "../src/message/node-protocol-version.js";
import { agentRef, nodeRPC, nodesFixture, registration, seedRound } from "./fixtures/node.js";

test("incompatible nodes cannot register or claim, including an existing session after restart", async t => {
  const f = await nodesFixture(t);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const reg = registration();
  const send = async (method: "register" | "claim", params: unknown, capability?: string) => {
    const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: {
      "content-type": "application/json", authorization: "Bearer worker-token", ...(capability ? { [NODE_PROTOCOL_HEADER]: capability } : {}),
    }, body: JSON.stringify({ protocolVersion: "harness/1", requestID: randomUUID(), binding: worker.binding, method, params }) });
    return { status: response.status, body: await response.json() as { error?: { code: string; disposition: string } } };
  };
  for (const capability of [undefined, "unsupported", "fragment-2-report-finalize-3", "fragment-2-report-finalize-3-validation-ref-1", "fragment-2-report-finalize-3-validation-ref-1-driver-ref-1", "fragment-2-report-finalize-3-validation-ref-1-driver-ref-1-dispatch-bind-2"]) {
    const denied = await send("register", reg, capability);
    assert.equal(denied.status, 426); assert.equal(denied.body.error?.code, "PROTOCOL_MISMATCH");
    assert.equal(denied.body.error?.disposition, "rejected");
  }
  assert.equal(f.observer.query("SELECT COUNT(*) n FROM node_sessions")[0]!.n, 0);
  await nodeRPC(f.endpoint, worker.binding, "register", reg);
  const job = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 100_000 });
  await f.restart();
  const claim = { nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID: randomUUID() };
  for (const capability of [undefined, "unsupported", "fragment-2-report-finalize-3", "fragment-2-report-finalize-3-validation-ref-1", "fragment-2-report-finalize-3-validation-ref-1-driver-ref-1", "fragment-2-report-finalize-3-validation-ref-1-driver-ref-1-dispatch-bind-2"]) {
    const denied = await send("claim", claim, capability);
    assert.equal(denied.status, 426); assert.equal(denied.body.error?.code, "PROTOCOL_MISMATCH");
    assert.equal(denied.body.error?.disposition, "rejected");
  }
  const before = f.observer.query("SELECT state,assignment_epoch FROM validation_jobs WHERE id=?", [job.jobID])[0]!;
  assert.equal(before.state, "pending"); assert.equal(before.assignment_epoch, 0);
  assert.equal(f.observer.query("SELECT COUNT(*) n FROM history WHERE type='validation.claimed'")[0]!.n, 0);
  const accepted = await nodeRPC(f.endpoint, worker.binding, "claim", claim);
  assert(accepted.assignment);
  assert.equal(f.observer.query("SELECT assignment_epoch FROM validation_jobs WHERE id=?", [job.jobID])[0]!.assignment_epoch, 1);
});

for (const oldCapability of [undefined, "fragment-2-report-finalize-3"]) test("new SDK detects an incompatible coordinator before registering a node", async t => {
  const f = await nodesFixture(t);
  let nodeRequests = 0;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    if (incoming.url === "/v1/node") nodeRequests++;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string" && name !== "host" && name !== "content-length") headers[name] = value;
    const upstream = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers, body: Buffer.concat(chunks) });
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of upstream.headers) if (name !== NODE_PROTOCOL_HEADER) responseHeaders[name] = value;
    if (oldCapability) responseHeaders[NODE_PROTOCOL_HEADER] = oldCapability;
    outgoing.writeHead(upstream.status, responseHeaders); outgoing.end(Buffer.from(await upstream.arrayBuffer()));
  })().catch(error => outgoing.destroy(error)); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const address = proxy.address(); assert(address && typeof address !== "string");
  const session = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { throw new Error("must not execute"); } });
  await assert.rejects(node.start(), (error: unknown) => !!error && typeof error === "object" && "info" in error
    && (error.info as { code?: string }).code === "PROTOCOL_MISMATCH");
  assert.equal(nodeRequests, 0);
  assert.equal(f.observer.query("SELECT COUNT(*) n FROM node_sessions")[0]!.n, 0);
  assert.equal(NODE_PROTOCOL_CAPABILITY, "fragment-2-report-finalize-3-validation-ref-1-driver-ref-1-dispatch-bind-2-submit-input-1-continuation-1-checkpoint-1-policy-source-1-command-source-1");
});

test("upgraded node replays an already committed claim without changing its identity", async t => {
  const f = await nodesFixture(t);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const reg = registration(); await nodeRPC(f.endpoint, worker.binding, "register", reg);
  const job = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 100_000 });
  const claim = { nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID: randomUUID() };
  const original = await nodeRPC(f.endpoint, worker.binding, "claim", claim);
  assert(original.assignment);
  await f.restart();
  const rejected = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID: randomUUID(), binding: worker.binding, method: "claim", params: claim }) });
  assert.equal(rejected.status, 426);
  assert.deepEqual(await nodeRPC(f.endpoint, worker.binding, "claim", claim), original);
  assert.equal(f.observer.query("SELECT assignment_epoch FROM validation_jobs WHERE id=?", [job.jobID])[0]!.assignment_epoch, 1);
  assert.equal(f.observer.query("SELECT COUNT(*) n FROM history WHERE type='validation.claimed'")[0]!.n, 1);
  // The controlled upgrade still permits an in-flight legacy report to be
  // delivered under its original assignment; only new claims are gated.
  const report = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID: randomUUID(), binding: worker.binding, method: "report",
      params: { nodeID: reg.nodeID, incarnation: reg.incarnation, assignment: original.assignment, conclusion: { valid: true, issue: null } } }) });
  assert.equal(report.status, 200); assert.equal((await report.json() as { ok: boolean }).ok, true);
  assert.equal(f.observer.query("SELECT state FROM validation_jobs WHERE id=?", [job.jobID])[0]!.state, "accepted");
});
