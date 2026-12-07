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

for (const when of ["before", "after"] as const) for (const expire of [false, true]) test(`T09 ${when} execute intent uncertainty ${expire ? "cannot dispatch after expiry" : "revalidates and replays its identity"}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t09-intent-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseVerify!: () => void;
  const gate = new Promise<void>(resolve => { releaseVerify = resolve; });
  let verificationSeen = false, executeCalls = 0;
  const intents: any[] = [];
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (expire && intents.length > 0 && request.method === "claim") { outgoing.destroy(); return; }
      if (request.method === "verifyLease" && request.params.grant?.kind === "action" && intents.length > 0) { verificationSeen = true; await gate; }
      if (request.method === "dispatchAction") {
        intents.push(request.params);
        if (intents.length === 1 && when === "before") { outgoing.destroy(); return; }
      }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text();
      if (request.method === "dispatchAction" && intents.length === 1 && when === "after" && JSON.parse(text).ok) { outgoing.destroy(); return; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++;
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    await client.client.submit({ requestKey: "lost-execute-intent", agent: agentRef, input: "input", config: null });
    await eventually(() => intents.length === 1 && verificationSeen, "intent response lost and original grant revalidation held");
    const first = intents[0];
    assert.equal(provider.records().requests.length, 0); assert.equal(executeCalls, 0);
    assert.equal(f.observer.query("SELECT execute_dispatched FROM action_attempt_state WHERE attempt_id=?", [first.attemptID])[0]!.execute_dispatched, when === "after" ? 1 : 0);
    if (expire) f.clock.advance(first.grant.expiresAt - f.clock.now());
    releaseVerify();
    if (expire) {
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.equal(intents.length, 1); assert.equal(executeCalls, 0); assert.equal(provider.records().requests.length, 0);
      assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["attempt.execute_dispatched", first.actionID]).length, when === "after" ? 1 : 0);
    } else {
      await eventually(() => intents.length === 2 && provider.records().requests.length === 1, "same intent replayed and effect delivered");
      assert.deepEqual(intents[1], first);
      assert.equal(executeCalls, 1); assert.equal(provider.records().effects.length, 1);
      assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["attempt.execute_dispatched", first.actionID]).length, 1);
    }
  } finally { releaseVerify(); }
});
