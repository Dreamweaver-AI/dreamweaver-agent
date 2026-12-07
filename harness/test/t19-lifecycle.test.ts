import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { connectHarness, HarnessError, type CapacityContext } from "@dreamweaver_ai/agent/harness";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

test("T19 drain retains the active Action, refuses further claims, and interrupt revokes its Context", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 3_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const entered = deferred<CapacityContext<unknown>>(), release = deferred<void>();
  t.after(() => release.resolve());
  const calls: string[] = [];
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: ["first", "second"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["first", "second"] } };
  } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    calls.push(String(input)); entered.resolve(context); await release.promise;
    return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  await node.start();
  const run = await client.client.submit({ requestKey: "t19-drain", agent: agentRef, input: null, config: null });
  const context = await entered.promise;
  assert.equal(context.signal.aborted, false);
  const report = await node.stop({ mode: "drain", timeoutMs: 20 });
  assert.deepEqual(report, { stopped: false, remainingRunIDs: [], remainingActionIDs: [context.actionID] });
  assert.equal(context.signal.aborted, false);
  assert.equal(calls.length, 1);
  const originalLease = f.observer.query("SELECT expires_at FROM business_leases WHERE kind='action' AND subject_id=?", [context.actionID])[0]!;
  f.clock.advance(500);
  const renewed = await eventually(() => {
    const current = f.observer.query("SELECT expires_at,released FROM business_leases WHERE kind='action' AND subject_id=?", [context.actionID])[0];
    return current && (current.expires_at as number) > (originalLease.expires_at as number) ? current : false;
  }, "draining Action lease renewed");
  assert.equal(renewed.released, 0);
  assert.equal(calls.length, 1);
  const checkpoint = await context.saveCheckpoint({ inDrain: true });
  assert.equal(checkpoint.revision, 1);
  const again = await node.stop({ mode: "drain", timeoutMs: 0 });
  assert.deepEqual(again.remainingActionIDs, [context.actionID]);
  const interrupted = await node.stop({ mode: "interrupt", timeoutMs: 20 });
  assert.deepEqual(interrupted.remainingActionIDs, [context.actionID]);
  assert.equal(interrupted.stopped, false);
  assert.equal(context.signal.aborted, true);
  await assert.rejects(context.saveCheckpoint({ invalid: true }), error => error instanceof HarnessError && error.info.code === "EXECUTION_FENCED");
  await assert.rejects(node.stop({ mode: "drain", timeoutMs: 0 }), error => error instanceof HarnessError && error.info.code === "NODE_STATE_INVALID");
  const view = await client.client.getRun({ runID: run.runID });
  assert.equal(view.cancelRequested, false);
  assert.equal(calls.length, 1);
  release.resolve();
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 1_000 })).stopped, true);
  const lateReport = await eventually(() => f.observer.query("SELECT attempt_id,authority_json FROM action_reports WHERE action_id=?", [context.actionID])[0] || false, "late report stored");
  assert.equal(lateReport.attempt_id, context.attemptID);
  assert.equal(lateReport.authority_json, null);
  const validator = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  validator.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { throw new Error("late report must not cause execution"); } }, { create() { return {}; } });
  await validator.start();
  const observed = await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [context.actionID])[0];
    const value = row && JSON.parse(row.snapshot_json as string);
    return value?.latestObservation ? value : false;
  }, "interrupted executor's late observation");
  assert.equal(observed.latestObservation.acceptedAsOutcome, false);
  assert.equal(observed.outcome, null);
  t.diagnostic(JSON.stringify({ scenario: "drain-interrupt", requestKey: "t19-drain", runID: run.runID, actionID: context.actionID, attemptID: context.attemptID, checkpointRevision: checkpoint.revision, previousExpiry: originalLease.expires_at, renewedExpiry: renewed.expires_at, acceptedAsOutcome: observed.latestObservation.acceptedAsOutcome }));
  assert.throws(() => node.start(), error => error instanceof HarnessError && error.info.code === "NODE_STATE_INVALID");
});

test("T19 Session.close reports an uncooperative Action and retains its original report", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const entered = deferred<CapacityContext<unknown>>(), release = deferred<void>();
  t.after(() => release.resolve());
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } };
  } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    entered.resolve(context); await release.promise;
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  await node.start();
  const run = await client.client.submit({ requestKey: "t19-close", agent: agentRef, input: null, config: null });
  const context = await entered.promise;
  const report = await worker.close({ timeoutMs: 20 });
  assert.deepEqual(report, { stopped: false, remainingRunIDs: [], remainingActionIDs: [context.actionID] });
  assert.equal(context.signal.aborted, true);
  assert.deepEqual(await worker.close(), report);
  assert.equal((await client.client.getRun({ runID: run.runID })).cancelRequested, false);
  t.diagnostic(JSON.stringify({ scenario: "close-uncooperative", requestKey: "t19-close", runID: run.runID, actionID: context.actionID, attemptID: context.attemptID, stopped: report.stopped }));
  release.resolve();
});

test("T19 independent slots permit two Actions while a different Run's Driver is still in flight", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const actionGate = deferred<void>(), driverGate = deferred<void>(), driverEntered = deferred<void>();
  t.after(() => { actionGate.resolve(); driverGate.resolve(); });
  const entered: string[] = [];
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.run.input === "blocked-driver") { driverEntered.resolve(); await driverGate.promise; return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; }
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"] } };
  } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    entered.push(context.actionID); await actionGate.promise;
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  await node.start();
  const first = await client.client.submit({ requestKey: "t19-two-actions", agent: agentRef, input: null, config: null });
  await eventually(() => entered.length === 2, "both independent Action slots");
  const second = await client.client.submit({ requestKey: "t19-blocked-driver", agent: agentRef, input: "blocked-driver", config: null });
  await driverEntered.promise;
  const report = await node.stop({ mode: "drain", timeoutMs: 20 });
  assert.equal(report.stopped, false);
  assert.deepEqual(report.remainingRunIDs, [second.runID]);
  assert.deepEqual(new Set(report.remainingActionIDs), new Set(entered));
  assert.equal((await client.client.getRun({ runID: first.runID })).cancelRequested, false);
  t.diagnostic(JSON.stringify({ scenario: "independent-slots", runIDs: [first.runID, second.runID], actionIDs: entered, remainingRunIDs: report.remainingRunIDs, remainingActionIDs: report.remainingActionIDs }));
  driverGate.resolve(); actionGate.resolve();
  assert.equal((await node.stop({ mode: "drain", timeoutMs: 1_000 })).stopped, true);
});


test("T19 a late report is observation-only even while lease release is held in transit", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const releaseArrived = deferred<void>(), allowRelease = deferred<void>(), executeEntered = deferred<CapacityContext<unknown>>(), finishExecute = deferred<void>();
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body) as { method: string };
      if (request.method === "releaseLease") { releaseArrived.resolve(); await allowRelease.promise; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { finishExecute.resolve(); allowRelease.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }; } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) { executeEntered.resolve(context); await finishExecute.promise; return { payload: { kind: "succeeded", value: "late" }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  await node.start(); await client.client.submit({ requestKey: "t19-release-race", agent: agentRef, input: null, config: null });
  const context = await executeEntered.promise;
  const stopping = node.stop({ mode: "interrupt", timeoutMs: 1_000 });
  await releaseArrived.promise;
  const before = f.observer.query("SELECT released FROM business_leases WHERE kind='action' AND subject_id=?", [context.actionID])[0];
  assert.equal(before?.released, 0);
  finishExecute.resolve();
  const report = await eventually(() => f.observer.query("SELECT attempt_id,authority_json FROM action_reports WHERE action_id=?", [context.actionID])[0] || false, "report before held release");
  assert.equal(report.attempt_id, context.attemptID);
  assert.equal(report.authority_json, null);
  assert.equal(f.observer.query("SELECT released FROM business_leases WHERE kind='action' AND subject_id=?", [context.actionID])[0]?.released, 0);
  t.diagnostic(JSON.stringify({ scenario: "late-release-race", requestKey: "t19-release-race", runID: context.runID, actionID: context.actionID, attemptID: context.attemptID, releasedBeforeReport: 0, authority: report.authority_json }));
  allowRelease.resolve();
  assert.equal((await stopping).stopped, true);
});

test("T19 a delayed claim arriving after quiesce cannot assign more work", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const claimArrived = deferred<void>(), allowClaim = deferred<void>(), claimResponse = deferred<{ ok: boolean; error: { code: string } }>();
  const entered = deferred<CapacityContext<unknown>>(), finish = deferred<void>();
  let hold = false, held = false;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      let body = ""; for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body) as { method: string };
      const delayed = request.method === "claim" && hold && !held;
      if (delayed) { held = true; claimArrived.resolve(); await allowClaim.promise; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text(); if (delayed) claimResponse.resolve(JSON.parse(result));
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { finish.resolve(); allowClaim.resolve(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) { entered.resolve(context); await finish.promise; return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  await node.start(); const run = await client.client.submit({ requestKey: "t19-delayed-claim", agent: agentRef, input: null, config: null });
  const context = await entered.promise; hold = true; await claimArrived.promise;
  const draining = node.stop({ mode: "drain", timeoutMs: 20 });
  await eventually(() => f.observer.query("SELECT g.incarnation FROM node_claim_gates g JOIN node_sessions s ON s.incarnation=g.incarnation WHERE s.node_id='node-a' AND g.enabled=0")[0] || false, "coordinator claim gate");
  allowClaim.resolve();
  const response = await claimResponse.promise;
  assert.equal(response.ok, false); assert.equal(response.error.code, "NODE_STATE_INVALID");
  const report = await draining; assert.equal(report.stopped, false); assert.deepEqual(report.remainingActionIDs, [context.actionID]);
  t.diagnostic(JSON.stringify({ scenario: "delayed-claim", requestKey: "t19-delayed-claim", runID: run.runID, actionID: context.actionID, attemptID: context.attemptID, error: response.error.code }));
  finish.resolve(); assert.equal((await node.stop({ mode: "drain", timeoutMs: 1_000 })).stopped, true);
});


test("T19 Session.close reports a noncooperative effect while its independent provider keeps receiving requests", async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const directory = mkdtempSync(join(tmpdir(), "t19-provider-"));
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const server = await startEffectServer(provider);
  f.track({ async close() { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); } });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const entered = deferred<CapacityContext<unknown>>(), proceed = deferred<void>(), finished = deferred<void>();
  t.after(() => proceed.resolve());
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }; } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    const effect = async (phase: string) => {
      const response = await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: `${context.actionID}:${phase}`, value: phase }) });
      assert.equal(response.status, 200);
    };
    await effect("before-close"); entered.resolve(context); await proceed.promise;
    await effect("after-close"); finished.resolve();
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  await node.start();
  const run = await client.client.submit({ requestKey: "t19-external-close", agent: agentRef, input: null, config: null });
  const context = await entered.promise;
  const closeReport = await worker.close({ timeoutMs: 20 });
  assert.deepEqual(closeReport, { stopped: false, remainingRunIDs: [], remainingActionIDs: [context.actionID] });
  assert.equal(context.signal.aborted, true);
  assert.equal(provider.records().requests.length, 1);
  proceed.resolve(); await finished.promise;
  const records = provider.records();
  assert.deepEqual(records.requests.map(row => row.key), [`${context.actionID}:before-close`, `${context.actionID}:after-close`]);
  assert.equal(records.effects.length, 2);
  assert.equal((await client.client.getRun({ runID: run.runID })).cancelRequested, false);
  assert.deepEqual(await worker.close(), closeReport);
  t.diagnostic(JSON.stringify({ scenario: "external-after-close", requestKey: "t19-external-close", runID: run.runID, actionID: context.actionID, attemptID: context.attemptID, providerPID: process.pid, provider: records, closeReport }));
});
