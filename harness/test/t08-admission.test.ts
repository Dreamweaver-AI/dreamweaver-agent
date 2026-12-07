import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type ActionRequest, type CapacityDefinition, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

const policyRef = { id: "test.policy", version: "1" };
const capacityAction = (key: string): ActionRequest => ({ key, kind: "capacity", target: capacityRef, input: key, config: null });

for (const scenario of ["duplicate", "budget", "mixed-agent", "rewrite-key", "rewrite-kind", "rewrite-forbidden", "missing-fixed", "missing-pointer"] as const) {
  test(`T08 ${scenario} rejects the whole batch without external dispatch`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t08-provider-"));
    const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
    const server = await startEffectServer(provider);
    t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
    let driverCalls = 0, rewrites = 0, executions = 0;
    const policy: HostPolicy = { ref: policyRef, rewrite(request) {
      rewrites++;
      if (scenario === "rewrite-key") return { ...request, key: `changed-${request.key}` };
      if (scenario === "rewrite-kind") return { ...request, kind: "agent" };
      if (scenario === "rewrite-forbidden") return { ...request, target: { id: "ungranted", version: "1" } };
      return request;
    }, authorize() { return true; } };
    const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
      executions++;
      await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "received", value: input }) });
      throw new Error("business dispatch is forbidden in this test");
    }, async reconcile() { throw new Error("unexpected reconciliation"); } };
    const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const targetSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const usesPolicy = scenario.startsWith("rewrite-");
    const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, ...(usesPolicy ? { policies: [{ ref: policyRef, config: { purpose: "admission" } }] } : {}) });
    const target = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    if (usesPolicy) { origin.registerPolicy(policy); target.registerPolicy(policy); }
    target.registerCapacity(definition, { create() { return {}; } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
      driverCalls++;
      const actions: ActionRequest[] = scenario === "duplicate" ? [capacityAction("one"), capacityAction("one")]
        : scenario === "mixed-agent" ? [capacityAction("one"), { key: "child", kind: "agent", target: { ...agentRef, version: "missing" }, input: "child", config: null }]
        : scenario === "missing-fixed" ? [capacityAction("one"), { ...capacityAction("two"), target: { ...capacityRef, version: "missing" } }]
        : scenario === "missing-pointer" ? [capacityAction("one"), { ...capacityAction("two"), target: { id: capacityRef.id } }]
        : [capacityAction("one"), capacityAction("two")];
      return { kind: "dispatch", continuation: { entry: "next", state: null }, actions, wait: { all: scenario === "duplicate" ? ["one"] : actions.map(action => action.key) } };
    } });
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: `t08-${scenario}`, agent: agentRef, input: "input", config: null, ...(scenario === "budget" ? { limits: { maxActions: 1 } } : {}) });
    await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
      return row && JSON.parse(row.snapshot_json as string).blocked || false;
    }, `${scenario} blocked`);
    const run = await client.client.getRun({ runID: receipt.runID });
    assert.equal(run.outcome, null); assert.equal(run.frameCount, 1); assert.equal(run.rootActionCount, 0);
    assert.equal(driverCalls, 1);
    const frames = f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]);
    assert.equal(frames.length, 1); assert.equal(frames[0]!.state, "open");
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
    assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 0);
    assert.equal(provider.records().requests.length, 0); assert.equal(executions, 0);
    if (usesPolicy) assert(rewrites > 0, "the selected policy actually rewrote the request");
    if (scenario === "budget") assert.equal(run.blocked?.code, "LIMIT_EXCEEDED");
    if (scenario === "duplicate") assert.equal(run.blocked?.code, "INVALID_DECISION");
    if (scenario === "rewrite-key" || scenario === "rewrite-kind") assert.equal(run.blocked?.code, "INVALID_DECISION");
    if (scenario === "rewrite-forbidden") assert.equal(run.blocked?.code, "FORBIDDEN");
    if (scenario === "missing-fixed" || scenario === "missing-pointer") {
      assert.equal(run.blocked?.code, "VERSION_UNAVAILABLE");
      assert.equal(f.clock.now(), 1000, "an unknown fixed Ref or absent pointer blocks without waiting for the deadline");
    }
    if (scenario === "mixed-agent") {
      assert.equal(run.blocked?.code, "VERSION_UNAVAILABLE");
      assert.equal(f.observer.query("SELECT * FROM runs WHERE parent_action_id IS NOT NULL").length, 0);
      const candidate = f.observer.query("SELECT decision_json FROM frame_candidates WHERE frame_id=?", [frames[0]!.id as string])[0]!;
      assert.deepEqual(JSON.parse(candidate.decision_json as string).actions.map((action: ActionRequest) => action.kind), ["capacity", "agent"]);
    }
  });
}
