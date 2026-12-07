import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T09 a dispatched external request may take effect after its original lease expires", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t09-late-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseEffect!: () => void, reached = false, actionID = "", attemptID = "", calls = 0, blockClaims = false;
  const gate = new Promise<void>(resolve => { releaseEffect = resolve; });
  const effectProxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks); reached = true; blockClaims = true; await gate;
      const response = await fetch(`${effectServer.url}${incoming.url}`, { method: incoming.method, headers: { "content-type": "application/json" }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json" }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  const nodeProxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (blockClaims && request.method === "claim") { outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  effectProxy.listen(0, "127.0.0.1"); nodeProxy.listen(0, "127.0.0.1"); await Promise.all([once(effectProxy, "listening"), once(nodeProxy, "listening")]);
  t.after(async () => { for (const proxy of [effectProxy, nodeProxy]) await new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }); });
  const effectAddress = effectProxy.address(), nodeAddress = nodeProxy.address(); assert(effectAddress && typeof effectAddress !== "string"); assert(nodeAddress && typeof nodeAddress !== "string");
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    calls++; actionID = context.actionID; attemptID = context.attemptID;
    const response = await fetch(`http://127.0.0.1:${effectAddress.port}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: await response.json() as never }, evidence: null, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${nodeAddress.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    await client.client.submit({ requestKey: "late-external-effect", agent: agentRef, input: "input", config: null });
    await eventually(() => reached && actionID !== "" && attemptID !== "", "external request in flight");
    const lease = f.observer.query("SELECT * FROM business_leases WHERE kind=? AND subject_id=?", ["action", actionID])[0]!;
    const intent = f.observer.query("SELECT execute_dispatched FROM action_attempt_state WHERE attempt_id=?", [attemptID])[0]!;
    assert.equal(intent.execute_dispatched, 1); assert.equal(provider.records().requests.length, 0);
    f.clock.advance((lease.expires_at as number) - f.clock.now());
    releaseEffect();
    await eventually(() => provider.records().effects.length === 1, "provider applies delayed effect");
    assert.equal(calls, 1); assert.equal(provider.records().requests.length, 1);
    const action = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]!.snapshot_json as string);
    assert.equal(action.executionCount, 1);
  } finally { releaseEffect(); blockClaims = false; }
});
