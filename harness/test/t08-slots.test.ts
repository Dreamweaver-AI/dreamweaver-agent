import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T08 asynchronous admission releases the Driver slot and serializes preparations", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t08-slots-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  const secondRef = { ...agentRef, version: "2" }, policyRef = { id: "test.policy", version: "1" };
  let releaseAuthorization!: () => void;
  const authorizationGate = new Promise<void>(resolve => { releaseAuthorization = resolve; });
  let active = 0, maxActive = 0, authorizationCalls = 0, secondDriverCalls = 0, blockHelperClaims = false;
  const policy: HostPolicy = { ref: policyRef, rewrite(request) { return request; }, async authorize() {
    authorizationCalls++; active++; maxActive = Math.max(maxActive, active);
    try { await authorizationGate; return true; } finally { active--; }
  } };
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "received", value: input }) });
    throw new Error("unexpected execute");
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (blockHelperClaims && request.method === "claim") { outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text();
      if (request.method === "report" && request.params.assignment?.payload?.phase === "input" && request.params.assignment.payload.ref.version === "2" && JSON.parse(text).ok) blockHelperClaims = true;
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const helperSession = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }] });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const helper = helperSession.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  origin.registerPolicy(policy); target.registerPolicy(policy); target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"] } };
  } });
  target.registerAgent({ ref: secondRef, validateInput() {}, validateOutput() {}, advance() { secondDriverCalls++; return { kind: "complete", outcome: { kind: "failed", error: { code: "TEST", message: "done", details: null } }, remainingActions: "cancel" }; } });
  helper.registerAgent({ ref: secondRef, validateInput() {}, validateOutput() {}, advance() { assert.fail("helper handles input validation only"); } });
  try {
    await target.start(); await helper.start(); await origin.start();
    const first = await client.client.submit({ requestKey: "async-admission", agent: agentRef, input: "first", config: null });
    await eventually(() => authorizationCalls === 1 && active === 1, "first admission authorization held");
    const second = await client.client.submit({ requestKey: "independent-driver", agent: secondRef, input: "second", config: null });
    await eventually(() => secondDriverCalls === 1, "same target node executes independent Driver");
    assert.equal(authorizationCalls, 1); assert.equal(maxActive, 1); assert.equal(active, 1);
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [first.runID]).length, 0);
    assert.equal(provider.records().requests.length, 0);
    const secondFrame = f.observer.query("SELECT * FROM driver_jobs WHERE run_id=?", [second.runID])[0]!;
    const secondAssignment = JSON.parse(secondFrame.assignment_json as string);
    assert.equal(secondAssignment.nodeID, "node-b");
    releaseAuthorization();
    await eventually(() => authorizationCalls === 2, "second admission after first finishes");
    assert.equal(maxActive, 1);
  } finally { releaseAuthorization(); }
});
