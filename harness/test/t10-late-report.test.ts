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

test("T10 late success from an old Attempt is observable but cannot overwrite the new owner's terminal outcome", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory"); f.auth.replace(credentials);
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t10-late-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseOld!: () => void, blockClaims = false, oldActionID = "", oldAttemptID = "", executeCalls = 0, reconcileCalls = 0;
  const gate = new Promise<void>(resolve => { releaseOld = resolve; });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (blockClaims && request.method === "claim") { outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const terminal = { kind: "failed" as const, error: { code: "RECONCILED", message: "authoritative result", details: null } };
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++; oldActionID = context.actionID; oldAttemptID = context.attemptID;
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    blockClaims = true; await gate;
    return { payload: { kind: "succeeded", value: "late" }, evidence: { effect: "observed" }, measurements: [{ name: "late", value: 1, unit: "count" }] };
  }, async reconcile() {
    reconcileCalls++;
    return { payload: { kind: "settled", result: terminal }, evidence: { checked: true }, measurements: [] };
  } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const sessionC = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const first = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const next = sessionC.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  first.registerCapacity(definition, { create() { return {}; } }); next.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await first.start(); await origin.start();
    await client.client.submit({ requestKey: "late-success-observation", agent: agentRef, input: "input", config: null });
    await eventually(() => oldActionID !== "" && provider.records().effects.length === 1 && blockClaims, "old effect before report");
    const lease = f.observer.query("SELECT * FROM business_leases WHERE kind=? AND subject_id=?", ["action", oldActionID])[0]!;
    f.clock.advance((lease.expires_at as number) - f.clock.now());
    await next.start();
    const settled = await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [oldActionID])[0];
      const view = row && JSON.parse(row.snapshot_json as string);
      return view?.outcome ? view : false;
    }, "new owner settles via reconciliation");
    assert.deepEqual(settled.outcome, terminal); assert.notEqual(settled.latestAttempt.id, oldAttemptID);
    const settledAt = settled.settledAt, authoritativeObservation = settled.outcomeObservationID;
    releaseOld();
    await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [oldActionID])[0];
      const view = row && JSON.parse(row.snapshot_json as string);
      return view?.latestObservation?.attemptID === oldAttemptID ? view : false;
    }, "late execute observation");
    const action = await client.client.getAction({ actionID: oldActionID });
    assert.deepEqual(action.outcome, terminal); assert.equal(action.settledAt, settledAt); assert.equal(action.outcomeObservationID, authoritativeObservation);
    assert.equal(action.latestObservation?.source, "execute"); assert.equal(action.latestObservation?.attemptID, oldAttemptID);
    assert.deepEqual(action.latestObservation?.result, { kind: "succeeded", value: "late" });
    assert.equal(action.latestObservation?.acceptedAsOutcome, false);
    assert.deepEqual(action.latestObservation?.measurements, [{ name: "late", value: 1, unit: "count" }]);
    const history = await client.client.getHistory({ subject: { kind: "action", actionID: oldActionID } });
    const observations = history.items.filter(item => item.type === "action.observed");
    assert.equal(observations.length, 2);
    const prior = (observations[0]!.data as { observation: { id: string; measurements: unknown[] } }).observation;
    assert.equal(prior.id, authoritativeObservation); assert.deepEqual(prior.measurements, []);
    assert.equal(observations[1]!.attemptID, oldAttemptID);
    assert.deepEqual((observations[1]!.data as { observation: unknown }).observation, action.latestObservation);
    assert.equal(f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [oldActionID]).length, 2);
    assert.equal(executeCalls, 1); assert.equal(reconcileCalls, 1); assert.equal(provider.records().requests.length, 1);
  } finally { releaseOld(); blockClaims = false; }
});
