import assert from "node:assert/strict";
import { connectHarness } from "@dreamweaver_ai/agent/harness";

const endpoint = process.argv[2];
const worker = await connectHarness({ endpoint, tokenProvider: () => "worker-token" });
const client = await connectHarness({ endpoint, tokenProvider: () => "alice-token" });
const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
const frames = [];
node.registerAgent({
  ref: { id: "test.agent", version: "1" }, validateInput() {}, validateOutput() {},
  advance(input) {
    frames.push(structuredClone(input));
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "child", state: null }, actions: [
      { key: "child", kind: "agent", target: { id: "test.child", version: "1" }, input: { message: "child input" }, config: { child: true } },
    ], wait: { all: ["child"] } };
    assert.equal(input.wake.kind, "results");
    return { kind: "complete", outcome: input.wake.facts[0].outcome, remainingActions: "cancel" };
  },
});
await node.start();
const request = { requestKey: "t13-independent", agent: { id: "test.agent", version: "1" }, input: null, config: null, limits: { maxActions: 2, maxFrames: 2, maxDepth: 1 } };
const receipt = await client.client.submit(request);
assert.deepEqual(await client.client.submit(request), receipt);
let run;
const deadline = Date.now() + 10000;
while (Date.now() < deadline) {
  run = await client.client.getRun({ runID: receipt.runID });
  if (run.lifecycle === "completed" || run.blocked) break;
  await new Promise(resolve => setTimeout(resolve, 10));
}
await client.close(); await worker.close();
assert.equal(run?.lifecycle, "completed", JSON.stringify(run?.blocked));
assert.deepEqual(run.outcome, { kind: "succeeded", value: { message: "child input" } });
process.stdout.write(JSON.stringify({ pid: process.pid, receipt, run, frames }));
