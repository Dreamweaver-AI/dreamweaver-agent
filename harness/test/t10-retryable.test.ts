import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type BindingContext, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["retry", "budget", "cancel", "handoff", "missing-evidence"] as const) test(`T10 retryable reconciliation ${mode} honors the safe evidence and dispatch gates`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory");
  if (mode === "handoff" && Array.isArray(credentials[1]!.grant.nodeIDs)) credentials[1]!.grant.nodeIDs.push("node-d");
  f.auth.replace(credentials);
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t10-retry-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseOld!: () => void, releaseReconcile!: () => void, releaseIntent!: () => void;
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; }), reconcileGate = new Promise<void>(resolve => { releaseReconcile = resolve; });
  const intentGate = new Promise<void>(resolve => { releaseIntent = resolve; });
  let blockOldClaims = false, blockNextClaims = false, heldIntent = false, actionID = "", firstAttempt = "", secondAttempt = "", thirdAttempt = "", executeCalls = 0, reconcileCalls = 0, reconcileEnvelope: any;
  const bindings: { phase: string; attemptID: string }[] = [], disposed: string[] = [];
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
  const continuationProxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "reportAction" && request.params.phase === "reconcile" && !reconcileEnvelope) reconcileEnvelope = request;
      if (blockNextClaims && request.method === "claim") { outgoing.destroy(); return; }
      if (mode === "handoff" && request.method === "dispatchAction" && request.params.attemptID === secondAttempt) { heldIntent = true; await intentGate; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  continuationProxy.listen(0, "127.0.0.1"); await once(continuationProxy, "listening");
  t.after(() => new Promise<void>(resolve => { continuationProxy.close(() => resolve()); continuationProxy.closeAllConnections(); }));
  const nextAddress = continuationProxy.address(); assert(nextAddress && typeof nextAddress !== "string");
  const definition: CapacityDefinition<{ phase: string }> = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++; actionID = context.actionID; assert.equal(context.deps.phase, "execute");
    if (executeCalls === 1) { firstAttempt = context.attemptID; blockOldClaims = true; await oldGate; return { payload: { kind: "failed", error: { code: "OLD", message: "late", details: null } }, evidence: null, measurements: [] }; }
    assert.equal(context.attemptID, secondAttempt);
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: "done" }, evidence: { provider: "controlled" }, measurements: [] };
  }, async reconcile(_input, context) {
    reconcileCalls++; if (reconcileCalls === 1) secondAttempt = context.attemptID; else thirdAttempt = context.attemptID; assert.equal(context.deps.phase, "reconcile");
    const requests = provider.records().requests.length; assert.equal(requests, 0);
    if (mode === "cancel") await reconcileGate;
    const evidence = mode === "missing-evidence" ? null : { providerRequests: requests, instrumentedNotSubmitted: true };
    const measurements = [{ name: "rechecks", value: 1, unit: "count" }];
    if (mode === "handoff" && reconcileCalls > 1) return { payload: { kind: "unresolved", reason: { code: "AGAIN", message: "rechecked", details: null } }, evidence, measurements };
    return { payload: { kind: "retryable" }, evidence, measurements };
  } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const sessionC = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${nextAddress.port}`, tokenProvider: () => "worker-token" }));
  const sessionD = mode === "handoff" ? f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" })) : null;
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const first = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const next = sessionC.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  const last = sessionD?.createNode({ nodeID: "node-d", concurrency: { runs: 1, actions: 1 } });
  const binding = { create(context: BindingContext) { bindings.push({ phase: context.phase, attemptID: context.attemptID }); return { phase: context.phase }; }, dispose(deps: { phase: string }) { disposed.push(deps.phase); } };
  first.registerCapacity(definition, binding); next.registerCapacity(definition, binding); last?.registerCapacity(definition, binding);
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await first.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: `retryable-${mode}`, agent: agentRef, input: "input", config: null, limits: { maxExecutionsPerAction: mode === "budget" ? 1 : 2 } });
    await eventually(() => actionID !== "" && blockOldClaims, "first execute held before external request");
    const lease = f.observer.query("SELECT * FROM business_leases WHERE kind=? AND subject_id=?", ["action", actionID])[0]!;
    f.clock.advance((lease.expires_at as number) - f.clock.now());
    await next.start();
    await eventually(() => reconcileCalls === 1, "new Attempt reconciles");
    assert.notEqual(secondAttempt, firstAttempt); assert.equal(provider.records().requests.length, 0);
    if (mode === "cancel") {
      const store = new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number, clock: f.clock });
      try {
        const row = store.query("SELECT revision,snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!;
        const previous = JSON.parse(row.snapshot_json as string);
        store.commit(batch("controlled-cancel", [write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [previous.revision + 1, { json: { ...previous, revision: previous.revision + 1, cancelRequested: true } }, receipt.runID, row.revision as number])]));
      } finally { store.close(); }
    }
    releaseReconcile();
    const report = await eventually(() => f.observer.query("SELECT * FROM action_reports WHERE action_id=? AND attempt_id=? AND phase=?", [actionID, secondAttempt, "reconcile"])[0], "retryable report stored");
    assert.equal(JSON.parse(report.report_json as string).value.payload.kind, "retryable");
    const observation = await eventually(() => f.observer.query("SELECT * FROM action_observations WHERE id=?", [report.id as string])[0], "reconciliation observation");
    const observed = JSON.parse(observation.snapshot_json as string);
    assert.equal(observed.source, "reconcile"); assert.equal(observed.attemptID, secondAttempt); assert.equal(observed.result, null);
    if (mode !== "cancel") {
      const publicHistory = await client.client.getHistory({ subject: { kind: "action", actionID } });
      const publicObservation = publicHistory.items.find(item => item.type === "action.observed" && (item.data as { observation?: { id?: string } }).observation?.id === observed.id)!;
      assert(publicObservation); assert.equal(publicObservation.runID, receipt.runID); assert.equal(publicObservation.attemptID, secondAttempt);
      assert.deepEqual((publicObservation.data as { observation: unknown }).observation, observed);
    }
    if (mode === "missing-evidence") assert.equal(observed.validationError.code, "RESULT_CONTRACT_VIOLATION");
    else {
      assert.deepEqual(observed.evidence, { providerRequests: 0, instrumentedNotSubmitted: true });
      assert.deepEqual(observed.measurements, [{ name: "rechecks", value: 1, unit: "count" }]);
      assert.equal(f.observer.query("SELECT * FROM action_measurements WHERE observation_id=?", [report.id as string]).length, 1);
    }
    if (mode === "handoff") {
      await eventually(() => heldIntent && f.observer.query("SELECT * FROM action_retry_authorizations WHERE action_id=? AND consumed=0", [actionID])[0], "retry authorization persisted before intent");
      const nextLease = f.observer.query("SELECT * FROM business_leases WHERE kind=? AND subject_id=?", ["action", actionID])[0]!;
      assert.equal(nextLease.attempt_id, secondAttempt);
      blockNextClaims = true; f.clock.advance((nextLease.expires_at as number) - f.clock.now());
      releaseIntent(); await last!.start();
      const thirdReport = await eventually(() => thirdAttempt !== "" && f.observer.query("SELECT * FROM action_reports WHERE action_id=? AND attempt_id=? AND phase=?", [actionID, thirdAttempt, "reconcile"])[0], "replacement Attempt rechecks");
      const thirdObservation = await eventually(() => f.observer.query("SELECT * FROM action_observations WHERE id=?", [thirdReport.id as string])[0], "unresolved observation");
      assert.equal(JSON.parse(thirdObservation.snapshot_json as string).reported.payload.kind, "unresolved");
      assert.equal(f.observer.query("SELECT * FROM action_measurements WHERE observation_id=?", [thirdReport.id as string]).length, 1);
      const history = await client.client.getHistory({ subject: { kind: "action", actionID } });
      const unresolved = history.items.find(item => item.type === "action.observed" && item.attemptID === thirdAttempt)!;
      assert.deepEqual((unresolved.data as { observation: unknown }).observation, JSON.parse(thirdObservation.snapshot_json as string));
      assert.notEqual(thirdAttempt, secondAttempt); assert.notEqual(thirdAttempt, firstAttempt);
      assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 0);
      assert.deepEqual(bindings.map(item => item.phase), ["execute", "reconcile", "execute", "reconcile"]);
      assert.equal(bindings[1]!.attemptID, secondAttempt); assert.equal(bindings[2]!.attemptID, secondAttempt); assert.equal(bindings[3]!.attemptID, thirdAttempt);
    } else if (mode === "retry") {
      await eventually(() => executeCalls === 2 && provider.records().effects.length === 1, "same Attempt executes after safe retryable evidence");
      assert.deepEqual(bindings.map(item => item.phase), ["execute", "reconcile", "execute"]);
      assert.equal(bindings[1]!.attemptID, bindings[2]!.attemptID);
      await eventually(() => disposed.includes("reconcile"), "reconcile dependencies disposed before later execute");
      assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=? AND operation_id IS NULL", ["attempt.execute_dispatched", actionID]).length, 2);
      assert.equal(provider.records().requests.length, 1);
      assert(reconcileEnvelope);
      const replay = async (envelope: any) => {
        const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify({ ...envelope, requestID: randomUUID() }) });
        return await response.json() as { ok: boolean };
      };
      assert.equal((await replay(reconcileEnvelope)).ok, true);
      const conflict = structuredClone(reconcileEnvelope); conflict.params.report.value.evidence = { providerRequests: 999 };
      assert.equal((await replay(conflict)).ok, false);
      assert.equal(f.observer.query("SELECT * FROM action_observations WHERE id=?", [report.id as string]).length, 1);
      assert.equal(f.observer.query("SELECT * FROM action_measurements WHERE observation_id=?", [report.id as string]).length, 1);
      assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=? AND operation_id IS NULL", ["action.report_conflict", actionID]).length, 1);
    } else {
      if (mode === "budget" || mode === "missing-evidence") await eventually(() => {
        const action = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]!.snapshot_json as string);
        return action.blocked?.code === (mode === "budget" ? "LIMIT_EXCEEDED" : "RECONCILIATION_REQUIRED");
      }, "retry budget blocks");
      else await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 0);
    }
  } finally { releaseOld(); releaseReconcile(); releaseIntent(); blockOldClaims = false; blockNextClaims = false; }
});
