import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { connectHarness, HarnessError, type CapacityContext, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import type { BusinessLeaseGrant } from "../src/contract/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture, nodeRPC, rejects } from "./fixtures/node.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(r => { resolve = r; }), resolve: (value: T) => resolve(value) }; }

async function setup(t: TestContext) {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 30_000, assignmentTTLms: 1_500, heartbeatMs: 100, pollMs: 1 });
  const provider = new ExternalEffectStore(join(f.directory, "network-provider.sqlite"));
  const effectServer = await startEffectServer(provider);
  f.track({ async close() { await effectServer.close(); provider.close(); } });
  let partition = false;
  const dropped = deferred<void>(), successfulRenewal = deferred<void>();
  const traffic: { method: string; state: string; actionID?: string; attemptID?: string }[] = [];
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      const item = { method: request.method as string, state: partition ? "dropped" : "forwarded", actionID: request.params?.grant?.subjectID as string | undefined, attemptID: request.params?.grant?.attemptID as string | undefined };
      traffic.push(item);
      if (partition && incoming.url === "/v1/node") { dropped.resolve(); outgoing.destroy(); return; }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const result = await response.text();
      if (request.method === "renewLease" && request.params.grant?.kind === "action" && JSON.parse(result).ok) successfulRenewal.resolve();
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(async () => { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const entered = deferred<CapacityContext<unknown>>(), finish = deferred<void>(), disconnected = deferred<void>();
  t.after(() => finish.resolve());
  let executeCalls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError(error) { if (error.disposition === "uncertain") disconnected.resolve(); } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    return input.wake.kind === "start" ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "once", config: null }], wait: { all: ["effect"] } }
      : { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++;
    const response = await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input, writer: { attemptID: context.attemptID, epoch: context.attemptNumber, pid: process.pid } }) });
    assert.equal(response.status, 200); entered.resolve(context); await finish.promise;
    return { payload: { kind: "succeeded", value: "old" }, evidence: { receipt: provider.records().effects[0]!.id }, measurements: [] };
  }, async reconcile() { throw new Error("original must not reconcile"); } }, { create() { return {}; } });
  await node.start();
  const run = await client.client.submit({ requestKey: `t19-network-${t.name.includes("replacement") ? "replacement" : "reconnect"}`, agent: agentRef, input: null, config: null });
  const context = await entered.promise;
  const row = f.observer.query("SELECT * FROM business_leases WHERE kind='action' AND subject_id=?", [context.actionID])[0]!;
  const grant: BusinessLeaseGrant = { kind: "action", subjectID: context.actionID, nodeID: row.node_id as string, workerPrincipalID: row.worker_principal_id as string, incarnation: row.incarnation as string, epoch: row.epoch as number, expiresAt: row.expires_at as number, attemptID: row.attempt_id as string, attemptNumber: row.attempt_number as number };
  partition = true; await dropped.promise; await disconnected.promise;
  assert(traffic.some(item => item.state === "dropped"));
  assert.equal(context.signal.aborted, false);
  await assert.rejects(context.saveCheckpoint({ blocked: true }), rejects("EXECUTION_FENCED"));
  return { f, worker, client, node, provider, effectServer, context, run, grant, traffic, successfulRenewal, finish,
    restore() { partition = false; }, executeCalls: () => executeCalls };
}

test("T19 temporary network partition requires authorized renewal before the same Action resumes", { timeout: 15000 }, async t => {
  const s = await setup(t);
  s.restore(); await s.successfulRenewal.promise;
  let checkpoint: Awaited<ReturnType<typeof s.context.saveCheckpoint>> | undefined;
  const deadline = performance.now() + 3_000;
  while (!checkpoint && performance.now() < deadline) {
    try { checkpoint = await s.context.saveCheckpoint({ resumed: true }); }
    catch (error) { if (!(error instanceof HarnessError) || error.info.code !== "EXECUTION_FENCED") throw error; await new Promise<void>(resolve => setImmediate(resolve)); }
  }
  assert(checkpoint); assert.equal(checkpoint.revision, 1);
  const row = s.f.observer.query("SELECT * FROM business_leases WHERE kind='action' AND subject_id=?", [s.context.actionID])[0]!;
  assert.equal(row.attempt_id, s.context.attemptID); assert.equal(row.epoch, s.grant.epoch); assert.equal(row.incarnation, s.grant.incarnation);
  assert(s.traffic.some(item => item.method === "renewLease" && item.state === "forwarded" && item.actionID === s.context.actionID && item.attemptID === s.context.attemptID));
  s.finish.resolve();
  await eventually(() => { const row = s.f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [s.run.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome || false; }, "original Action completes after revalidation");
  assert.equal(s.executeCalls(), 1); assert.equal(s.provider.records().effects.length, 1); assert.equal(s.provider.records().requests.length, 1);
  t.diagnostic(JSON.stringify({ scenario: "reconnect", runID: s.run.runID, actionID: s.context.actionID, attemptID: s.context.attemptID, epoch: s.grant.epoch, checkpoint, provider: s.provider.records(), traffic: s.traffic.filter(item => item.state === "dropped" || ["renewLease", "verifyLease"].includes(item.method)).slice(-20) }));
});

test("T19 partitioned old executor cannot revive after lease expiry and replacement", { timeout: 15000 }, async t => {
  const s = await setup(t);
  s.f.clock.advance(1_501);
  const replacementSession = s.f.track(await connectHarness({ endpoint: s.f.endpoint, tokenProvider: () => "worker-token" }));
  const replacement = replacementSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  let recovery: CapacityContext<unknown> | undefined, replacementExecute = 0;
  const capacity: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { replacementExecute++; throw new Error("must not execute"); }, async reconcile(_input, context) {
    recovery = context;
    const response = await fetch(`${s.effectServer.url}/records`); const records = await response.json() as { effects: { id: string; key: string }[] };
    const receipt = records.effects.find(value => value.key === context.actionID); assert(receipt);
    return { payload: { kind: "settled", result: { kind: "succeeded", value: "reconciled" } }, evidence: { receipt: receipt.id }, measurements: [] };
  } };
  replacement.registerCapacity(capacity, { create() { return {}; } }); await replacement.start();
  await eventually(() => !!recovery, "replacement reconciles same Action");
  assert(recovery); assert.equal(recovery.actionID, s.context.actionID); assert.notEqual(recovery.attemptID, s.context.attemptID); assert(recovery.attemptNumber > s.context.attemptNumber);
  const identity = { nodeID: s.grant.nodeID, incarnation: s.grant.incarnation, grant: s.grant };
  await assert.rejects(nodeRPC(s.f.endpoint, s.worker.binding, "verifyLease", identity), rejects("EXECUTION_FENCED"));
  await assert.rejects(nodeRPC(s.f.endpoint, s.worker.binding, "renewLease", { ...identity, renewRequestID: "stale-network-renew" }), rejects("EXECUTION_FENCED"));
  s.restore();
  await eventually(() => s.context.signal.aborted, "old local context aborted after reconnection");
  await assert.rejects(s.context.saveCheckpoint({ stale: true }), rejects("EXECUTION_FENCED"));
  await eventually(() => { const row = s.f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [s.context.actionID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.value === "reconciled" || false; }, "replacement outcome committed");
  s.finish.resolve();
  const old = await eventually(() => s.f.observer.query("SELECT authority_json,attempt_id FROM action_reports WHERE action_id=? AND attempt_id=? AND phase='execute'", [s.context.actionID, s.context.attemptID])[0] || false, "old late report recorded");
  assert.equal(old.authority_json, null);
  const snapshot = JSON.parse(s.f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [s.context.actionID])[0]!.snapshot_json as string);
  assert.deepEqual(snapshot.outcome, { kind: "succeeded", value: "reconciled" });
  assert.equal(s.executeCalls(), 1); assert.equal(replacementExecute, 0); assert.equal(s.provider.records().effects.length, 1); assert.equal(s.provider.records().requests.length, 1);
  t.diagnostic(JSON.stringify({ scenario: "replacement", runID: s.run.runID, actionID: s.context.actionID, oldAttemptID: s.context.attemptID, newAttemptID: recovery.attemptID, oldEpoch: s.grant.epoch, oldAuthority: old.authority_json, rejectedVerify: "EXECUTION_FENCED", rejectedRenew: "EXECUTION_FENCED", partitionedCalls: s.traffic.filter(item => item.state === "dropped").length, provider: s.provider.records() }));
});
