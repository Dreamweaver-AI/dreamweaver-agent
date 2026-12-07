import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness, type AdvanceInput, type Decision } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T06 expired Driver assignment re-evaluates the same immutable frame and late report cannot overwrite completion", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const inputs: AdvanceInput[] = [];
  let release!: (decision: Decision) => void;
  const stalled = new Promise<Decision>(resolve => { release = resolve; });
  const a = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const b = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const completed = (value: string): Decision => ({ kind: "complete", outcome: { kind: "succeeded", value }, remainingActions: "cancel" });
  a.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { inputs.push(structuredClone(input)); return stalled; } });
  b.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { inputs.push(structuredClone(input)); return completed("second"); } });
  t.after(() => release(completed("late")));
  await a.start();
  const receipt = await client.client.submit({ requestKey: "same-frame", agent: agentRef, input: { fixed: true }, config: null, limits: { maxFrames: 1 } });
  await eventually(() => inputs.length === 1 || false, "first Driver call");
  f.clock.advance(101); await b.start();
  await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).lifecycle === "completed" || false;
  }, "second Driver completes");
  assert.equal(inputs.length, 2); assert.deepEqual(inputs[1], inputs[0]);
  const before = await client.client.getRun({ runID: receipt.runID });
  assert.deepEqual(before.outcome, { kind: "succeeded", value: "second" });
  assert.equal(before.frameCount, 1);
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
  release(completed("late"));
  await a.stop({ mode: "drain", timeoutMs: 500 });
  assert.deepEqual(await client.client.getRun({ runID: receipt.runID }), before);
  assert.equal(f.observer.query("SELECT * FROM history WHERE subject_id=? AND type='core.complete'", [receipt.runID]).length, 1);
});
