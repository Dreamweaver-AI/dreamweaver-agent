import assert from "node:assert/strict";
import { connectHarness } from "@dreamweaver_ai/agent/harness";

const session = await connectHarness({ endpoint: process.argv[2], tokenProvider: () => "worker-token" });
const node = session.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
node.registerAgent({ ref: { id: "test.agent", version: "1" }, validateInput() {}, validateOutput() {}, advance() { throw new Error("no business execution in T04"); } });
await node.start();
assert.deepEqual(await session.close(), { stopped: true, remainingRunIDs: [], remainingActionIDs: [] });
process.stdout.write(JSON.stringify({ started: true, pid: process.pid }));
