import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const mode of ["exact", "ascii-over", "utf8-over"] as const) test(`T08 continuation state ${mode} enforces canonical JSON byte limit before dispatch`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const info = await client.getInfo();
  const state = mode === "utf8-over" ? "界".repeat(Math.ceil((info.maxValueBytes - 1) / 3)) : "x".repeat(info.maxValueBytes - 2 + (mode === "ascii-over" ? 1 : 0));
  const bytes = Buffer.byteLength(JSON.stringify(state), "utf8");
  assert.equal(bytes <= info.maxValueBytes, mode === "exact");
  if (mode === "exact") assert.equal(bytes, info.maxValueBytes);
  let executes = 0, delivered = "";
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() {
    executes++; return { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
    delivered = input.continuation.state as string;
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: `continuation-${mode}`, agent: agentRef, input: null, config: null });
  await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    const view = row && JSON.parse(row.snapshot_json as string);
    return view && (view.blocked || view.outcome) ? view : false;
  }, "continuation admission decision");
  const run = await client.client.getRun({ runID: receipt.runID });
  if (mode === "exact") {
    assert.equal(run.outcome?.kind, "succeeded"); assert.equal(executes, 1); assert.equal(delivered, state);
  } else {
    assert.equal(run.blocked?.code, "LIMIT_EXCEEDED"); assert.equal(run.outcome, null);
    assert.equal(executes, 0); assert.equal(delivered, ""); assert.equal(run.rootActionCount, 0); assert.equal(run.frameCount, 1);
    assert.equal(f.observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
    assert.equal(f.observer.query("SELECT id FROM waits WHERE run_id=?", [receipt.runID]).length, 0);
    assert.equal(f.observer.query("SELECT state FROM frames WHERE run_id=?", [receipt.runID])[0]?.state, "open");
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.suspend", receipt.runID]).length, 0);
  }
});
