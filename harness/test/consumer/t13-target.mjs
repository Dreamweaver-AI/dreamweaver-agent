import assert from "node:assert/strict";
import { connectHarness } from "@dreamweaver_ai/agent/harness";

const [endpoint, effectURL] = process.argv.slice(2);
const worker = await connectHarness({ endpoint, tokenProvider: () => "worker-token" });
const node = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
const frames = [], outputs = [];
node.registerAgent({
  ref: { id: "test.child", version: "1" }, validateInput(input) { assert.deepEqual(input, { message: "child input" }); },
  validateOutput(output) { outputs.push(structuredClone(output)); },
  advance(input) {
    frames.push(structuredClone(input));
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "effect", state: null }, actions: [
      { key: "effect", kind: "capacity", target: { id: "test.echo", version: "1" }, input: input.run.input, config: null },
    ], wait: { all: ["effect"] } };
    assert.equal(input.wake.kind, "results");
    return { kind: "complete", outcome: input.wake.facts[0].outcome, remainingActions: "cancel" };
  },
});
node.registerCapacity({
  ref: { id: "test.echo", version: "1" }, validateInput() {}, validateOutput() {},
  async execute(input, context) {
    const response = await fetch(`${effectURL}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    assert.equal(response.status, 200);
    const receipt = await response.json();
    return { payload: { kind: "succeeded", value: input }, evidence: { receiptID: receipt.id }, measurements: [] };
  },
}, { create() { return {}; } });
await node.start();
process.send?.({ ready: true, pid: process.pid });
await new Promise(resolve => process.once("message", resolve));
await worker.close();
process.send?.({ frames, outputs });
process.disconnect?.();
