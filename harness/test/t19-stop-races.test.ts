import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { createHarnessNode } from "../src/capacity/index.js";
import type { NodeCall } from "../src/contract/index.js";
import { agentRef, eventually, nodesFixture, seedRound } from "./fixtures/node.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

test("T19 stop between registration response and start continuation cannot revive the node", async () => {
  const registration = deferred<unknown>(); const calls: string[] = [];
  const call = (async (method: string) => { calls.push(method); if (method === "register") return registration.promise; if (method === "unregister") return { stopped: true }; throw new Error(`unexpected ${method}`); }) as NodeCall;
  const node = createHarnessNode({ nodeID: "race", concurrency: { runs: 1, actions: 1 } }, { binding: { domainID: "domain", principalID: "worker" }, maxValueBytes: 262144, call });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { throw new Error("not reached"); } });
  const starting = node.start();
  registration.resolve({ nodeID: "race", incarnation: "fixture", expiresAt: 20000, serverTime: 1000, heartbeatMs: 10000, pollMs: 1 });
  const stopping = node.stop({ mode: "interrupt", timeoutMs: 1000 });
  await assert.rejects(starting, error => !!error && typeof error === "object" && "info" in error && (error.info as { code?: string }).code === "NODE_STATE_INVALID");
  assert.equal((await stopping).stopped, true);
  assert(!calls.includes("claim"));
  assert.throws(() => node.start(), error => !!error && typeof error === "object" && "info" in error && (error.info as { code?: string }).code === "NODE_STATE_INVALID");
});

test("T19 pending start acknowledgement is reported as remaining Run and released on interrupt", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 3_000 });
  const entered = deferred<{ runID: string; assignmentID: string; incarnation: string }>(), release = deferred<void>(), late = deferred<{ ok: boolean }>();
  const renewalCommitted = deferred<void>(), renewalReply = deferred<void>();
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body) as { method: string; params: { assignment?: { start?: boolean; runID: string; assignmentID: string; incarnation: string } } };
      if (request.method === "report" && request.params.assignment?.start) { entered.resolve(request.params.assignment); await release.promise; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text();
      if (request.method === "renewLease") { renewalCommitted.resolve(); await renewalReply.promise; }
      if (request.method === "report" && request.params.assignment?.start) late.resolve(JSON.parse(result));
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { release.resolve(); renewalReply.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { throw new Error("start held"); } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "t19-start-held", agent: agentRef, input: null, config: null });
  const assignment = await entered.promise;
  assert.equal(assignment.runID, receipt.runID);
  const draining = await node.stop({ mode: "drain", timeoutMs: 20 });
  assert.deepEqual(draining, { stopped: false, remainingRunIDs: [receipt.runID], remainingActionIDs: [] });
  const beforeRenewal = f.observer.query("SELECT expires_at FROM business_leases WHERE kind='run' AND subject_id=?", [receipt.runID])[0]!;
  f.clock.advance(500);
  await renewalCommitted.promise;
  const renewed = f.observer.query("SELECT expires_at FROM business_leases WHERE kind='run' AND subject_id=?", [receipt.runID])[0]!;
  assert((renewed.expires_at as number) > (beforeRenewal.expires_at as number));
  await node.stop({ mode: "interrupt", timeoutMs: 500 });
  const lease = await eventually(() => { const row = f.observer.query("SELECT released,epoch FROM business_leases WHERE kind='run' AND subject_id=?", [receipt.runID])[0]; return row?.released === 1 ? row : false; }, "original Run lease released");
  renewalReply.resolve(); release.resolve(); assert.equal((await late.promise).ok, false);
  t.diagnostic(JSON.stringify({ requestKey: "t19-start-held", runID: receipt.runID, assignmentID: assignment.assignmentID, incarnation: assignment.incarnation, released: lease.released, epoch: lease.epoch, beforeRenewal: beforeRenewal.expires_at, renewedExpiry: renewed.expires_at }));
});

test("T19 drain during inline input validation still reports the original validation conclusion", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let draining: Promise<unknown> | undefined;
  node.registerAgent({ ref: agentRef, validateInput() { draining = node.stop({ mode: "drain", timeoutMs: 1000 }); }, validateOutput() {}, advance() { throw new Error("pure validation"); } });
  const round = seedRound(f.databasePath, f.observer, f.clock.now());
  await node.start();
  const accepted = await eventually(() => { const row = f.observer.query("SELECT state,assignment_id FROM validation_jobs WHERE id=?", [round.jobID])[0]; return row?.state === "accepted" ? row : false; }, "validation committed during drain");
  assert(draining); await draining;
  t.diagnostic(JSON.stringify({ roundID: round.roundID, jobID: round.jobID, assignmentID: accepted.assignment_id, state: accepted.state }));
});

test("T19 a fatal claim failure interrupts active Action and releases its original lease", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const entered = deferred<{ actionID: string; runID: string; attemptID: string; signal: AbortSignal }>(), finish = deferred<void>();
  let failClaim = false;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body) as { method: string; requestID: string; binding: unknown };
      if (request.method === "claim" && failClaim) {
        outgoing.writeHead(200, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: request.requestID, binding: request.binding, ok: false,
          error: { code: "NODE_STATE_INVALID", message: "injected fatal claim rejection", disposition: "rejected", details: null, retryAfterMs: null } }));
        return;
      }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { finish.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: { id: "test.echo", version: "1" }, input: null, config: null }], wait: { all: ["effect"] } }; } });
  node.registerCapacity({ ref: { id: "test.echo", version: "1" }, validateInput() {}, validateOutput() {}, async execute(_input, context) { entered.resolve(context); await finish.promise; return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  await node.start(); const receipt = await client.client.submit({ requestKey: "t19-fatal-claim", agent: agentRef, input: null, config: null });
  const context = await entered.promise; failClaim = true;
  await eventually(() => context.signal.aborted || false, "fatal claim interrupted Action");
  const lease = await eventually(() => { const row = f.observer.query("SELECT released,epoch FROM business_leases WHERE kind='action' AND subject_id=?", [context.actionID])[0]; return row?.released === 1 ? row : false; }, "fatal halt released original Action lease");
  const stopped = await node.stop({ mode: "interrupt", timeoutMs: 20 });
  assert.equal(stopped.stopped, false); assert.deepEqual(stopped.remainingActionIDs, [context.actionID]);
  t.diagnostic(JSON.stringify({ runID: receipt.runID, actionID: context.actionID, attemptID: context.attemptID, released: lease.released, epoch: lease.epoch }));
  finish.resolve();
});

test("T19 pending Action report validation identifies its Run and Action in stop report", async () => {
  const entered = deferred<void>(), resume = deferred<void>();
  const capacity = { id: "validation-capacity", version: "1" }, policy = { id: "validation-policy", version: "1" };
  const prepared = { key: "one", kind: "capacity" as const, target: capacity, input: "fixed", config: null, policies: [{ ref: policy, config: null }] };
  const report = { payload: { kind: "succeeded", value: "value" }, evidence: null, measurements: [] };
  let claimed = false;
  const call = (async (method: string, params: any) => {
    if (method === "register") return { ...params, expiresAt: 20000, serverTime: 1000, heartbeatMs: 10000, pollMs: 1 };
    if (method === "claim") {
      if (claimed) return { assignment: null }; claimed = true;
      return { assignment: { nodeID: params.nodeID, incarnation: params.incarnation, jobID: "job", roundID: "round", assignmentID: "assignment", assignmentEpoch: 1, deadlineAt: 5000, roundDeadlineAt: 10000,
        payload: { kind: "capacity", ref: capacity, phase: "report-output", value: "value", config: null, principalID: "alice", operation: "client.submit",
          context: { domainID: "domain", rootID: "root", runID: "run-fixed", frameID: "frame", actionID: "action-fixed", attemptID: "attempt", reportID: "report", reportPhase: "execute", prepared, policies: prepared.policies, originalReport: report } } } };
    }
    if (method === "verifyValidation") return { valid: true };
    if (method === "unregister") return { stopped: true };
    if (method === "quiesce") return { quiesced: true };
    if (method === "report") return { conclusion: params.conclusion };
    throw new Error(`unexpected ${method}`);
  }) as NodeCall;
  const node = createHarnessNode({ nodeID: "validation-node", concurrency: { runs: 1, actions: 1 } }, { binding: { domainID: "domain", principalID: "worker" }, maxValueBytes: 262144, call });
  node.registerCapacity({ ref: capacity, validateInput() {}, validateOutput() {}, async execute() { throw new Error("not executed"); } }, { create() { return {}; } });
  node.registerPolicy({ ref: policy, async authorize() { entered.resolve(); await resume.promise; return true; } });
  await node.start(); await entered.promise;
  const result = await node.stop({ mode: "interrupt", timeoutMs: 0 });
  assert.deepEqual(result, { stopped: false, remainingRunIDs: ["run-fixed"], remainingActionIDs: ["action-fixed"] });
  resume.resolve(); assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 1000 })).stopped, true);
});
