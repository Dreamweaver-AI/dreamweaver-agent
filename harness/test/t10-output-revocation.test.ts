import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T10 revoked worker authorization during output policy await cannot run the validator", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t10-output-auth-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let release!: () => void, authorizationCalls = 0, outputCalls = 0, executeCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const policyRef = { id: "test.policy", version: "1" };
  const policy: HostPolicy = { ref: policyRef, async authorize(_request, context) {
    if (context.phase === "execution" && ++authorizationCalls === 2) await gate;
    return true;
  } };
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() { outputCalls++; }, async execute(input, context) {
    executeCalls++;
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: "fixed" }, evidence: { origin: "provider" }, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }] });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  origin.registerPolicy(policy); target.registerPolicy(policy); target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "output-authorization-revoked", agent: agentRef, input: "input", config: null });
    await eventually(() => authorizationCalls === 2, "output policy authorization held");
    const report = f.observer.query("SELECT r.* FROM action_reports r JOIN actions a ON a.id=r.action_id WHERE a.run_id=?", [receipt.runID])[0]!;
    const round = f.observer.query("SELECT * FROM prepare_rounds WHERE owner_kind=? AND owner_id=?", ["report", report.id as string])[0]!;
    const credentials = nodeCredentials(); credentials[1]!.grant.definitions = credentials[1]!.grant.definitions.filter(item => item.kind !== "capacity");
    f.auth.replace(credentials);
    release();
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(outputCalls, 0); assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 1);
    assert.equal(f.observer.query("SELECT report_json FROM action_reports WHERE id=?", [report.id as string])[0]!.report_json, report.report_json);
    assert.equal(f.observer.query("SELECT state FROM report_processing WHERE report_id=?", [report.id as string])[0]!.state, "validation");
    assert.equal(f.observer.query("SELECT deadline_at FROM prepare_rounds WHERE id=?", [round.id as string])[0]!.deadline_at, round.deadline_at);
    const action = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [report.action_id as string])[0]!.snapshot_json as string);
    assert.equal(action.outcome, null);
  } finally { release(); }
});
