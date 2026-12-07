import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { capacityRef } from "./node.js";

const session = await connectHarness({ endpoint: process.argv[2]!, tokenProvider: () => "worker-token" });
const node = session.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
  process.send?.({ kind: "unexpected-execute", pid: process.pid, actionID: context.actionID, attemptID: context.attemptID });
  throw new Error("recheck-only was upgraded to execute");
}, async reconcile(_input, context) {
  process.send?.({ kind: "reconcile-entered", pid: process.pid, runID: context.runID, actionID: context.actionID, attemptID: context.attemptID });
  await new Promise<void>(() => {});
  throw new Error("unreachable");
} }, { create() { return {}; } });
await node.start();
process.send?.({ kind: "ready", pid: process.pid });
