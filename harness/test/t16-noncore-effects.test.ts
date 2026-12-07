import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness, type ActionView, type Checkpoint, type RunView } from "@dreamweaver_ai/agent/harness";
import { canonicalJson } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

type Request = { method: string; params: Record<string, any> };

for (const target of ["action.execute_intent", "action.report_received", "action.checkpoint"] as const) for (const boundary of ["before", "after"] as const) {
  test(`T16 ${target} ${boundary} COMMIT recovers original node identity and independent effect`, { timeout: 20000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 120000, assignmentTTLms: 20000 });
    const directory = mkdtempSync(join(tmpdir(), "harness-t16-noncore-effect-"));
    const provider = new ExternalEffectStore(join(directory, "provider.sqlite")), providerServer = await startEffectServer(provider);
    t.after(async () => { await providerServer.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
    const requests: Request[] = [];
    let nullCheckpointLookups = 0;
    const proxy = createServer((incoming, outgoing) => {
      void (async () => {
        const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks), request = JSON.parse(body.toString()) as Request;
        if (["dispatchAction", "reportAction", "checkpointAction", "readCheckpoint", "verifyLease"].includes(request.method)) requests.push(request);
        const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
        const text = await response.text();
        if (request.method === "readCheckpoint") { const envelope = JSON.parse(text); if (envelope.ok && envelope.result.checkpoint === null) nullCheckpointLookups++; }
        outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
      })().catch(() => outgoing.destroy());
    });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
    const address = proxy.address(); assert(address && typeof address !== "string");
    const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
    let armed = false, injected = false, original: CommitBatch | undefined, originalConnection: DatabaseSync | undefined, frozenStore: SQLiteStore | undefined;
    let effectsAtFault = -1, requestsAtFault = -1, executeCalls = 0, reconcileCalls = 0, driverCalls = 0, checkpointReturned: Checkpoint | undefined;
    t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
      if (!injected && input.kind === target) { armed = true; original = input; frozenStore = this; }
      try { return commit.call(this, input); } finally { armed = false; }
    });
    t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
      if (sql === "COMMIT" && armed) {
        armed = false; injected = true; originalConnection = this;
        const effects = provider.records(); effectsAtFault = effects.effects.length; requestsAtFault = effects.requests.length;
        if (boundary === "after") exec.call(this, sql);
        throw new Error(`injected ${boundary} ${target} COMMIT`);
      }
      return exec.call(this, sql);
    });
    const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const targetSession = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    const worker = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    worker.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
      executeCalls++;
      if (target === "action.checkpoint") checkpointReturned = await context.saveCheckpoint({ phase: "before-effect" });
      const receipt = await (await fetch(`${providerServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input, writer: { attemptID: context.attemptID, epoch: context.attemptNumber, pid: process.pid } }) })).json() as { id: string };
      return { payload: { kind: "succeeded", value: "effect result" }, evidence: { providerReceipt: receipt.id }, measurements: [] };
    }, async reconcile() { reconcileCalls++; throw new Error("Unexpected reconcile: original node should recover its operation"); } }, { create() { return {}; } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
      driverCalls++;
      return input.wake.kind === "start"
        ? { kind: "dispatch", continuation: { entry: "done", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["effect"] } }
        : { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    } });
    await worker.start(); await origin.start();
    const epochBefore = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    const submitted = await client.client.submit({ requestKey: `${target}-${boundary}`, agent: agentRef, input: null, config: null });
    await eventually(() => injected, "original COMMIT fault");
    assert(original); assert(frozenStore);
    assert.equal(effectsAtFault, target === "action.report_received" ? 1 : 0);
    assert.equal(requestsAtFault, effectsAtFault, "intent/checkpoint is confirmed before an external effect; report already follows it");
    await eventually(() => !frozenStore!.requiresRecovery, "same coordinator unfreezes after fencing");
    assert.throws(() => originalConnection!.prepare("SELECT 1").get());
    assert.equal(f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epochBefore + 1);
    try {
      await eventually(() => {
        const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0];
        const value = row && JSON.parse(row.snapshot_json as string) as RunView;
        return value?.outcome?.kind === "succeeded" ? value : false;
      }, "Run completes using original non-Core operation", 5000);
    } catch (error) {
      t.diagnostic(`recovery stalled: ${JSON.stringify({ target, boundary, executeCalls, reconcileCalls, checkpointSaves: requests.filter(request => request.method === "checkpointAction").length, nullCheckpointLookups, originalOperationID: original.operationID, historyRecords: f.observer.query("SELECT operation_id FROM history WHERE operation_id=?", [original.operationID]).length, effects: provider.records() })}`);
      throw error;
    }
    const actions = f.observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [submitted.runID]); assert.equal(actions.length, 1);
    const action = JSON.parse(actions[0]!.snapshot_json as string) as ActionView;
    assert.equal(action.id, original.subjectID); assert.equal(action.executionCount, 1); assert.equal(action.outcome?.kind, "succeeded");
    assert.equal(executeCalls, 1); assert.equal(reconcileCalls, 0); assert.equal(driverCalls, 2);
    assert.equal(f.observer.query("SELECT id FROM business_attempts WHERE action_id=?", [action.id]).length, 1);
    assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    assert.equal(provider.records().requests[0]!.reportedWriter?.attemptID, action.latestAttempt?.id);
    const proof = f.observer.query("SELECT operation_id,request_json FROM history WHERE operation_id=? AND type=?", [original.operationID, target]);
    assert.equal(proof.length, 1); assert.equal(proof[0]!.request_json, canonicalJson(original.request));
    const method = target === "action.execute_intent" ? "dispatchAction" : target === "action.report_received" ? "reportAction" : "checkpointAction";
    const calls = requests.filter(request => request.method === method && (method !== "reportAction" || request.params.phase === "execute"));
    assert(calls.length >= 1); for (const replay of calls.slice(1)) assert.deepEqual(replay.params, calls[0]!.params);
    if (target !== "action.checkpoint") assert(calls.length >= 2, "uncertain node call retries its original request identity");
    else {
      assert.deepEqual(checkpointReturned, { revision: 1, value: { phase: "before-effect" } }); assert.deepEqual(action.checkpoint, checkpointReturned);
      const lookups = requests.filter(request => request.method === "readCheckpoint"); assert(lookups.length >= 1);
      for (const lookup of lookups) { assert.equal(lookup.params.operationID, calls[0]!.params.operationID); assert.equal(lookup.params.attemptID, calls[0]!.params.attemptID); }
      assert.equal(calls.length, boundary === "before" ? 2 : 1, "only absent checkpoint receipt needs same-operation retransmission");
      assert.equal(f.observer.query("SELECT id FROM history WHERE type='checkpoint.committed' AND subject_id=?", [action.id]).length, 1);
    }
    const completed = await client.client.getRun({ runID: submitted.runID });
    assert.equal(completed.frameCount, 2); assert.equal(completed.outcome?.kind, "succeeded"); assert.notEqual(completed.completedAt, null);
    t.diagnostic(`non-Core effect recovery: ${JSON.stringify({ target, boundary, runID: submitted.runID, actionID: action.id, attemptID: action.latestAttempt?.id, originalOperationID: original.operationID, nodeCalls: calls.length, executionCount: action.executionCount, checkpointRevision: action.checkpoint.revision, providerRequests: provider.records().requests.length, effects: provider.records().effects.length })}`);
  });
}

for (const invalidation of ["expire", "cancel"] as const) test(`T16 missing checkpoint receipt cannot revive the original operation after ${invalidation}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120000, assignmentTTLms: 20000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t16-checkpoint-fenced-"));
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite")), effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const saves: Record<string, any>[] = [];
  let authoritativeNull = false, executeEnded = false, checkpointReturned = false, executeCalls = 0, checkpointError = "";
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false, operationID = "", store: SQLiteStore | undefined;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (!injected && input.kind === "action.checkpoint") { armed = true; operationID = input.operationID; store = this; }
    try { return commit.call(this, input); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; throw new Error("injected absent checkpoint before COMMIT"); }
    return exec.call(this, sql);
  });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString()) as Request;
      // The fixture isolates the original Context. A fresh recovery Attempt is
      // a different scenario and must not mask this stale-operation assertion.
      if (injected && request.method === "claim") { outgoing.destroy(); return; }
      if (request.method === "checkpointAction") saves.push(request.params);
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text(), envelope = JSON.parse(text);
      if (request.method === "readCheckpoint" && envelope.ok && envelope.result.checkpoint === null) { authoritativeNull = true; await gate; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const workerSession = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const worker = workerSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  worker.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++;
    try {
      try { await context.saveCheckpoint({ step: "pending" }); checkpointReturned = true; }
      catch (error: any) { checkpointError = error.info?.code ?? error.name; throw error; }
      await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
      return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
    } finally { executeEnded = true; }
  } }, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["effect"] } }; } });
  try {
    await worker.start(); await origin.start();
    const run = await client.client.submit({ requestKey: `checkpoint-fenced-${invalidation}`, agent: agentRef, input: null, config: null });
    await eventually(() => injected && authoritativeNull && !store!.requiresRecovery, "fenced absence response held before Context resumes");
    assert.equal(saves.length, 1); const original = saves[0]!;
    assert.equal(f.observer.query("SELECT operation_id FROM history WHERE operation_id=?", [operationID]).length, 0);
    assert.equal(provider.records().requests.length, 0);
    if (invalidation === "expire") f.clock.advance(original.grant.expiresAt - f.clock.now());
    else {
      await client.client.requestCancel({ requestKey: "cancel-while-checkpoint-unconfirmed", runID: run.runID, reason: "stop" });
      await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [original.actionID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "cancellation wins before absence response is delivered");
    }
    release();
    await eventually(() => executeEnded, "old Context rejects lost eligibility");
    assert.equal(checkpointReturned, false); assert.ok(checkpointError); assert.equal(executeCalls, 1);
    assert.equal(saves.length, 1, "old checkpoint is never retransmitted using expired/cancelled authority");
    assert.equal(f.observer.query("SELECT operation_id FROM history WHERE operation_id=?", [operationID]).length, 0);
    const action = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [original.actionID])[0]!.snapshot_json as string) as ActionView;
    assert.equal(action.checkpoint.revision, 0); assert.equal(action.latestAttempt?.id, original.attemptID);
    assert.equal(provider.records().requests.length, 0); assert.equal(provider.records().effects.length, 0);
    t.diagnostic(`stale checkpoint refused: ${JSON.stringify({ invalidation, actionID: action.id, attemptID: original.attemptID, operationID, checkpointError, saves: saves.length, effects: provider.records().effects.length })}`);
  } finally { release(); }
});
