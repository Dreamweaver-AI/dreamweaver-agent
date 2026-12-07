import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const revoked of ["business", "worker"] as const) test(`T12 ${revoked} revocation after dispatch retains only authorized source evidence`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 3000 });
  const credentials = nodeCredentials(); f.auth.replace(credentials);
  const dir = mkdtempSync(join(tmpdir(), "harness-t12-source-"));
  const provider = new ExternalEffectStore(join(dir, "effects.sqlite")); const effects = await startEffectServer(provider);
  t.after(async () => { await effects.close(); provider.close(); rmSync(dir, { recursive: true, force: true }); });
  let release!: () => void, outputCalls = 0, response: any;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    const upstream = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    const text = await upstream.text(); if (request.method === "reportAction") response = JSON.parse(text);
    outgoing.writeHead(upstream.status, { "content-type": "application/json", ...(upstream.headers.has("harness-node-capability") ? { "harness-node-capability": upstream.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() { outputCalls++; }, async execute(input, context) {
    await fetch(`${effects.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    await gate; return { payload: { kind: "succeeded", value: input }, evidence: { provider: "independent" }, measurements: [] };
  } };
  const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const targetSession = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } }; } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: `source-${revoked}`, agent: agentRef, input: null, config: null });
    await eventually(() => provider.records().requests.length === 1, "dispatched provider effect");
    const changed = nodeCredentials();
    changed[revoked === "business" ? 0 : 1]!.grant.definitions = changed[revoked === "business" ? 0 : 1]!.grant.definitions.filter(item => item.kind !== "capacity");
    f.auth.replace(changed); release();
    await eventually(() => response, "original report response");
    const rows = f.observer.query("SELECT r.* FROM action_reports r JOIN actions a ON a.id=r.action_id WHERE a.run_id=?", [receipt.runID]);
    if (revoked === "worker") { assert.equal(response.ok, false); assert.equal(response.error.code, "FORBIDDEN"); assert.equal(rows.length, 0); }
    else {
      assert.equal(response.ok, true); assert.equal(rows.length, 1); assert.equal(rows[0]!.authority_json, null);
      const original = JSON.parse(rows[0]!.report_json as string);
      assert.equal(original.value.payload.kind, "succeeded"); assert.deepEqual(original.value.evidence, { provider: "independent" });
      await eventually(() => f.observer.query("SELECT id FROM prepare_rounds WHERE owner_kind=? AND owner_id=?", ["report", rows[0]!.id as string]).length, "output validation pending");
      assert.equal(outputCalls, 0);
      assert.equal(f.observer.query("SELECT outcome_json FROM actions WHERE id=?", [rows[0]!.action_id as string])[0]!.outcome_json, null);
      f.auth.replace(credentials);
      const observation = await eventually(() => {
        const action = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [rows[0]!.action_id as string])[0];
        const observed = action && JSON.parse(action.snapshot_json as string).latestObservation;
        return observed?.id === rows[0]!.id && observed.validated ? observed : false;
      }, "fixed output validation after restored authorization");
      assert.equal(outputCalls, 1); assert.equal(observation.result.kind, "succeeded"); assert.equal(observation.acceptedAsOutcome, false);
      assert.equal(f.observer.query("SELECT outcome_json FROM actions WHERE id=?", [rows[0]!.action_id as string])[0]!.outcome_json, null);
    }
    assert.equal(provider.records().effects.length, 1);
  } finally { release(); }
});
