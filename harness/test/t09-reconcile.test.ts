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

test("T09 a new Attempt reconciles an uncertain prior execution with fresh dependencies", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t09-reconcile-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseOld!: () => void, blockOldClaims = false, executeCalls = 0, reconcileCalls = 0, actionID = "";
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
  const savedValue = { text: "c".repeat(70000) };
  const bindings: { phase: string; attemptID: string; marker: string }[] = [], disposed: string[] = [];
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (blockOldClaims && request.method === "claim") { outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const definition: CapacityDefinition<{ marker: string }> = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++; actionID = context.actionID; assert.equal(context.deps.marker, "execute");
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    assert.deepEqual(await context.saveCheckpoint(savedValue), { revision: 1, value: savedValue });
    blockOldClaims = true; await oldGate;
    return { payload: { kind: "succeeded", value: "late" }, evidence: null, measurements: [] };
  }, async reconcile(_input, context) {
    reconcileCalls++; assert.equal(context.deps.marker, "reconcile");
    assert.deepEqual(context.checkpoint, { revision: 1, value: savedValue });
    return { payload: { kind: "unresolved", reason: { code: "UNCERTAIN", message: "needs inspection", details: null } }, evidence: { checked: true }, measurements: [] };
  } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const sessionC = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const first = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const next = sessionC.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  const binding = { create(context: { phase: "execute" | "reconcile"; attemptID: string }) { const deps = { marker: context.phase }; bindings.push({ phase: context.phase, attemptID: context.attemptID, marker: deps.marker }); return deps; }, dispose(deps: { marker: string }) { disposed.push(deps.marker); } };
  first.registerCapacity(definition, binding); next.registerCapacity(definition, binding);
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await first.start(); await origin.start();
    await client.client.submit({ requestKey: "reconcile-after-unknown", agent: agentRef, input: "input", config: null });
    await eventually(() => actionID !== "" && provider.records().effects.length === 1 && blockOldClaims, "old execution effect before report");
    const oldLease = f.observer.query("SELECT * FROM business_leases WHERE kind=? AND subject_id=?", ["action", actionID])[0]!;
    const oldAttempt = oldLease.attempt_id as string;
    f.clock.advance((oldLease.expires_at as number) - f.clock.now());
    await next.start();
    const report = await eventually(() => f.observer.query("SELECT * FROM action_reports WHERE action_id=? AND phase=?", [actionID, "reconcile"])[0], "new Attempt reconciliation report");
    assert.notEqual(report.attempt_id, oldAttempt);
    assert.equal(executeCalls, 1); assert.equal(reconcileCalls, 1);
    assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    assert.deepEqual(bindings.map(value => value.phase), ["execute", "reconcile"]);
    assert.notEqual(bindings[0]!.attemptID, bindings[1]!.attemptID);
    await eventually(() => disposed.includes("reconcile"), "reconciliation dependency disposed");
    const raw = JSON.parse(report.report_json as string);
    assert.equal(raw.kind, "report"); assert.equal(raw.value.payload.kind, "unresolved");
    assert.deepEqual(raw.value.evidence, { checked: true });
    const action = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]!.snapshot_json as string);
    assert.equal(action.executionCount, 1); assert.equal(action.outcome, null);
    assert.equal(action.checkpoint.value, null); assert.equal(action.checkpoint.valueSource.encoding, "checkpoint-value-v1");
    const replay = f.observer.query("SELECT result_json FROM history WHERE type='validation.claimed' AND json_extract(result_json,'$.assignment.assignment.actionID')=?", [actionID]);
    assert.equal(replay.length, 1); assert.ok(Buffer.byteLength(replay[0]!.result_json as string) < 4096, "recovery claim reuses the original checkpoint source");
  } finally { releaseOld(); blockOldClaims = false; }
});
