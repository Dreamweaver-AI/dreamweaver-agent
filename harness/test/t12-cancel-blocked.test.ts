import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const scenario of ["blocked", "missing-start-version"] as const) test(`T12 cancels ${scenario} through Core without Driver or new frame`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t);
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const db = f.track(new DatabaseSync(f.databasePath));
  if (scenario === "missing-start-version") db.exec("CREATE TRIGGER t12_start_barrier BEFORE INSERT ON frames BEGIN SELECT RAISE(ABORT,'hold start'); END");
  let driverCalls = 0;
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { driverCalls++; throw new Error("test blocked Driver"); } });
  await node.start();
  const submitted = await client.client.submit({ requestKey: scenario, agent: agentRef, input: "input", config: null });
  if (scenario === "missing-start-version") { await node.stop({ mode: "interrupt", timeoutMs: 500 }); db.exec("DROP TRIGGER t12_start_barrier"); f.clock.advance(30001); }
  const before = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.blocked ? view : false; }, "blocked Run");
  if (scenario === "missing-start-version") { assert.equal(before.blocked.code, "VERSION_UNAVAILABLE"); assert.equal(before.frameCount, 0); assert.equal(driverCalls, 0); }
  else { assert.equal(before.frameCount, 1); assert.equal(driverCalls, 1); }
  const beforeCalls = driverCalls;
  await client.client.requestCancel({ requestKey: `cancel-${scenario}`, runID: submitted.runID, reason: "stop" });
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "cancelled without Agent");
  const result = await client.client.getRun({ runID: submitted.runID });
  assert.deepEqual(result.outcome, { kind: "cancelled", reason: "stop" }); assert.equal(result.frameCount, before.frameCount); assert.equal(driverCalls, beforeCalls);
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [submitted.runID]).length, before.frameCount);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", submitted.runID]).length, 1);
});
