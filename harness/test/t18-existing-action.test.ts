import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T18 reusing an accepted Action after adoption preserves its fixed Ref, input, config and policies", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20_000, assignmentTTLms: 5_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction");
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.adoptVersion"], domainVersion: true, definitions: [{ kind: "capacity", id: capacityRef.id }] } });
  f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t18-effects-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")); const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let releaseEffect!: () => void, releaseFrame!: () => void, timeoutSeen = false, oldCalls = 0, newCalls = 0;
  const effectGate = new Promise<void>(resolve => { releaseEffect = resolve; });
  const frameGate = new Promise<void>(resolve => { releaseFrame = resolve; });
  const policyRef = { id: "test.policy", version: "1" }, policyConfig = { stable: ["policy", 1] };
  const policy: HostPolicy = { ref: policyRef, rewrite(request) { return request; }, authorize() { return true; } };
  const original = { key: "old-action", kind: "capacity" as const, target: { id: capacityRef.id }, input: { original: true }, config: { stable: "config" } };
  const targetSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const target = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: policyConfig }] });
  target.registerPolicy(policy); origin.registerPolicy(policy);
  for (const version of ["1", "2"]) {
    const definition: CapacityDefinition = { ref: { ...capacityRef, version }, validateInput() {}, validateOutput() {}, async execute(input, context) {
      if (version === "1") oldCalls++; else newCalls++;
      await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: { version, input } }) });
      await effectGate;
      return { payload: { kind: "succeeded", value: version }, evidence: { version }, measurements: [] };
    }, async reconcile() { throw new Error("unexpected reconcile"); } };
    target.registerCapacity(definition, { create() { return {}; } });
  }
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [original], wait: { all: [original.key], timeoutMs: 500 } };
    if (input.wake.kind === "timeout") { timeoutSeen = true; await frameGate; return { kind: "dispatch", continuation: { entry: "again", state: null }, actions: [original], wait: { all: [original.key] } }; }
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  try {
    await target.start(); await origin.start();
    await admin.admin.adoptVersion({ requestKey: "default-old", kind: "capacity", ref: capacityRef, expectedRevision: 0, evidence: { test: "old" } });
    const receipt = await client.client.submit({ requestKey: "old-action-run", agent: agentRef, input: null, config: null });
    const actionRow = await eventually(() => f.observer.query("SELECT id,request_json,snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0] || false, "initial fixed Action");
    await eventually(() => oldCalls === 1 && provider.records().requests.length === 1, "old provider effect");
    const action = await client.client.getAction({ actionID: actionRow.id as string });
    assert.deepEqual(action.original, original); assert.deepEqual(action.request.target, capacityRef);
    assert.deepEqual(action.request.input, original.input); assert.deepEqual(action.request.config, original.config);
    assert.deepEqual(action.request.policies, [{ ref: policyRef, config: policyConfig }]);
    const wait = await eventually(() => f.observer.query("SELECT deadline_at FROM waits WHERE run_id=?", [receipt.runID])[0] || false, "initial wait");
    f.clock.advance((wait.deadline_at as number) - f.clock.now());
    await eventually(() => timeoutSeen, "second frame held");
    await admin.admin.adoptVersion({ requestKey: "default-new", kind: "capacity", ref: { ...capacityRef, version: "2" }, expectedRevision: 1, evidence: { test: "new" } });
    releaseFrame();
    await eventually(() => f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID]).length === 2, "reused Action rewait");
    const after = f.observer.query("SELECT id,request_json,snapshot_json FROM actions WHERE run_id=?", [receipt.runID]);
    assert.equal(after.length, 1); assert.equal(after[0]!.id, actionRow.id); assert.equal(after[0]!.request_json, actionRow.request_json);
    const replayed = await client.client.getAction({ actionID: action.id });
    assert.deepEqual(replayed.original, action.original); assert.deepEqual(replayed.request, action.request);
    releaseEffect();
    await eventually(() => { const r = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return r && JSON.parse(r.snapshot_json as string).lifecycle === "completed" || false; }, "Run completes after original effect");
    assert.equal(oldCalls, 1); assert.equal(newCalls, 0); assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    t.diagnostic(JSON.stringify({ runID: receipt.runID, actionID: action.id, frameIDs: f.observer.query("SELECT id FROM frames WHERE run_id=? ORDER BY number", [receipt.runID]).map(row => row.id), requestKeys: ["default-old", "default-new"], provider: provider.records() }));
  } finally { releaseEffect(); releaseFrame(); }
});
