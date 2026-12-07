import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, fixedActionValidationMatches, type CommitBatch } from "../src/persistence/index.js";
import { expandDispatchPayload } from "../src/contract/index.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const scenario of ["settlement and reopen", "cancelled observation", "referenced request and policies"] as const) test(`operator command source keeps native output through HTTP, ${scenario}`, { timeout: 15000 }, async t => {
  const cancelled = scenario === "cancelled observation", referenced = scenario === "referenced request and policies";
  const input = referenced ? { text: "i".repeat(70000) } : null, config = referenced ? { text: "c".repeat(24000) } : null;
  const policyRef = { id: "test.policy", version: "1" }, policyConfig = { text: "p".repeat(30000) };
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel");
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resolveAction", "client.getAction", "client.getRun", "client.getHistory", "client.getCommand"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: capacityRef.id }, { kind: "agent", id: agentRef.id }] } }); f.auth.replace(credentials);
  let calls = 0, validated = 0;
  const value = { text: "v".repeat(20000) }, evidence = { receipt: "e".repeat(18000) };
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  let admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, ...(referenced ? { policies: [{ ref: policyRef, config: policyConfig }] } : {}) });
  if (referenced) node.registerPolicy({ ref: policyRef, rewrite(request) { return request; }, authorize(request, context) { assert.deepEqual(context.config, policyConfig); assert.deepEqual(request.input, input); assert.deepEqual(request.config, config); return true; } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput(output) { assert.deepEqual(output, value); validated++; }, async execute() { calls++; throw new Error("external effect response unavailable"); } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(frame) {
    return frame.wake.kind === "start" ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input, config }], wait: { all: ["one"] } }
      : { kind: "complete", outcome: { kind: "succeeded", value: true }, remainingActions: "cancel" };
  } });
  await node.start(); const run = await client.client.submit({ requestKey: "operator-source", agent: agentRef, input: null, config: null });
  const row = await eventually(() => { const row = f.observer.query("SELECT * FROM actions WHERE run_id=?", [run.runID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked ? row : false; }, "unknown effect blocks original Action");
  if (cancelled) { await client.client.requestCancel({ requestKey: "cancel", runID: run.runID, reason: "stop" }); await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [run.runID])[0], "cancelled root completes"); }
  const action = await admin.client.getAction({ actionID: row.id as string });
  const request = { requestKey: "operator-source-settle", actionID: action.id, expectedRevision: action.revision, resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value }, measurements: [] }, evidence };
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) { const restore = setWholeJsonLimitForTest(32768); try { return commit.call(this, batch); } finally { restore(); } });
  const settled = await admin.admin.resolveAction(request);
  assert.equal(settled.outcome?.kind, cancelled ? "cancelled" : "succeeded"); assert.deepEqual(settled.latestObservation?.result, request.resolution.result); assert.deepEqual(settled.latestObservation?.evidence, evidence);
  assert.deepEqual(await admin.admin.resolveAction(request), settled);
  assert.deepEqual((await admin.client.getCommand({ requestKey: request.requestKey }))?.result, settled);
  const history = await admin.client.getHistory({ subject: { kind: "action", actionID: action.id } });
  assert.deepEqual((history.items.find(item => item.type === "action.observed" && (item.data as any).observation?.source === "operator")!.data as any).observation, settled.latestObservation);
  assert.equal(calls, 1); assert.equal(validated, 1);
  if (referenced) {
    const payload = f.observer.query("SELECT payload_json FROM validation_jobs").map(row => JSON.parse(row.payload_json as string))
      .find(payload => payload.operation === "admin.resolveAction");
    const expanded = expandDispatchPayload(payload) as any, encoded = row.request_json;
    assert.ok(expanded.context.actionRequestSource); assert.ok(expanded.context.policySource);
    const matches = (candidate: unknown) => fixedActionValidationMatches(f.observer, action.id, candidate, encoded);
    const restore = setWholeJsonLimitForTest(32768);
    try {
      assert.equal(matches(expanded), true);
      for (const mutate of [
        (p: any) => { p.context.actionRequestSource.source.value.id = "foreign-value"; },
        (p: any) => { p.context.actionRequestSource.actionID = "foreign-action"; },
        (p: any) => { p.context.policySource.incarnation = "foreign-registration"; },
        (p: any) => { p.context.prepared.input = { forged: true }; },
        (p: any) => { p.context.prepared.target.version = "different"; },
      ]) { const bad = structuredClone(expanded); mutate(bad); assert.equal(matches(bad), false); }
      const legacy = structuredClone(expanded);
      delete legacy.context.actionRequestSource; delete legacy.context.policySource;
      legacy.config = action.request.config; legacy.context.prepared = action.request; legacy.context.policies = action.request.policies;
      assert.equal(matches(legacy), true, "old pending jobs retain native request comparison without whole JSON encoding");
    } finally { restore(); }
  }
  assert.equal(f.observer.query("SELECT id FROM value_manifests WHERE id LIKE 'command-value:%'").length, 1);
  assert.ok(Buffer.byteLength(f.observer.query("SELECT result_json FROM commands WHERE request_key=?", [request.requestKey])[0]!.result_json as string) < 4096);
  if (!cancelled) {
    await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [run.runID])[0], "operator result wakes and completes the original Run");
    const runHistory = await admin.client.getHistory({ subject: { kind: "run", runID: run.runID } });
    const fact = runHistory.items.find(item => item.type === "wait.fact");
    assert.deepEqual((fact?.data as any).fact.outcome, request.resolution.result);
    const stored = f.observer.query("SELECT data_json FROM history WHERE subject_id=? AND type='wait.fact'", [run.runID])[0]!;
    assert.ok(Buffer.byteLength(stored.data_json as string) < 4096, "wait history reuses the original command-backed fact");
    assert.equal(JSON.parse(stored.data_json as string).encoding, "wait-fact-history-v1");
    for (const frame of f.observer.query("SELECT input_json FROM frames WHERE run_id=?", [run.runID])) assert.ok(Buffer.byteLength(frame.input_json as string) < (referenced ? 8192 : 4096));
  }
  await worker.close(); await f.restart(); admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  assert.deepEqual((await admin.client.getAction({ actionID: action.id })).latestObservation, settled.latestObservation);
  assert.deepEqual((await admin.client.getCommand({ requestKey: request.requestKey }))?.result, settled);
  assert.deepEqual(await admin.admin.resolveAction(request), settled); assert.equal(calls, 1);
});
