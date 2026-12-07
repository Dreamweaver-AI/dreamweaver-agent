import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T12 cancels a maxFrames-blocked Run without losing its fact or creating a frame", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t11-budget-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let drivers = 0;
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: { provider: "controlled" }, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    drivers++;
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  await target.start(); await origin.start();
  const receipt = await client.client.submit({ requestKey: "max-frames-wake", agent: agentRef, input: "input", config: null, limits: { maxFrames: 1 } });
  const blocked = await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    const run = row && JSON.parse(row.snapshot_json as string);
    return run?.blocked ? run : false;
  }, "frame budget blocks wake");
  assert.equal(blocked.blocked.code, "LIMIT_EXCEEDED"); assert.equal(blocked.frameCount, 1); assert.equal(blocked.outcome, null);
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
  assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 1);
  assert.equal(f.observer.query("SELECT winner FROM waits WHERE run_id=?", [receipt.runID])[0]!.winner, "results");
  assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.resume", receipt.runID]).length, 0);
  assert.equal(drivers, 1); assert.equal(provider.records().requests.length, 1);
  await client.client.requestCancel({ requestKey: "cancel-budget", runID: receipt.runID, reason: "stop" });
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "budget-blocked cancellation completes");
  const run = await client.client.getRun({ runID: receipt.runID });
  assert.deepEqual(run.outcome, { kind: "cancelled", reason: "stop" }); assert.equal(run.frameCount, 1); assert.equal(drivers, 1);
  assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 1);
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.resume", receipt.runID]).length, 0);
  assert.equal(provider.records().requests.length, 1);
});
