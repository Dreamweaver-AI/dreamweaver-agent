import assert from "node:assert/strict";
import { connectHarness } from "@dreamweaver_ai/agent/harness";

const endpoint = process.argv[2];
const worker = await connectHarness({ endpoint, tokenProvider: () => "worker-token" });
const client = await connectHarness({ endpoint, tokenProvider: () => "alice-token" });
const node = worker.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
const seen = { inputs: [], frames: [], outputs: [] };
node.registerAgent({
  ref: { id: "test.agent", version: "1" },
  validateInput(input) { seen.inputs.push(structuredClone(input)); },
  validateOutput(output) { seen.outputs.push(structuredClone(output)); assert.deepEqual(output, { message: "echo" }); },
  advance(input) { seen.frames.push(structuredClone(input)); return { kind: "complete", outcome: { kind: "succeeded", value: input.run.input }, remainingActions: "cancel" }; },
});
await node.start();
const request = { requestKey: "consumer-echo", agent: { id: "test.agent", version: "1" }, input: { message: "echo" }, config: { fixed: true }, limits: { maxFrames: 1 } };
const receipt = await client.client.submit(request);
assert.deepEqual(await client.client.submit(request), receipt);
let run;
const deadline = Date.now() + 8000;
while (Date.now() < deadline) {
  run = await client.client.getRun({ runID: receipt.runID });
  if (run.lifecycle === "completed") break;
  await new Promise(resolve => setTimeout(resolve, 10));
}
assert.equal(run?.lifecycle, "completed");
assert.deepEqual(run.outcome, { kind: "succeeded", value: request.input });
assert.equal(run.frameCount, 1);
assert.deepEqual(seen.inputs, [request.input]);
assert.deepEqual(seen.outputs, [request.input]);
assert.equal(seen.frames.length, 1);
assert.equal(seen.frames[0].run.id, receipt.runID);
assert.deepEqual(seen.frames[0].run.input, request.input);
assert.deepEqual(seen.frames[0].run.config, request.config);
assert.deepEqual(seen.frames[0].wake, { kind: "start" });
await client.close();
await worker.close();
process.stdout.write(JSON.stringify({ receipt, run, seen, pid: process.pid }));
