import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../../src/bootstrap.js";
import { StaticAuthentication } from "../../src/message/index.js";
import { FileResources } from "./external-effects.js";
import { agentRef, capacityRef, nodeCredentials } from "./node.js";

const [databasePath, mode, resourcePath, effectURL] = process.argv.slice(2);
if (!databasePath || !mode || !resourcePath || !effectURL) throw new Error("Missing fixture arguments");
const server = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()), node: { sessionTTLms: 10_000, assignmentTTLms: 600, heartbeatMs: 100, pollMs: 5 } });
const worker = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "worker-token" });
const client = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" });
const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
  if (mode === "idempotent" || mode === "absent-query") {
    const response = await fetch(`${effectURL}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: "once" }) });
    const receipt = await response.json();
    process.send?.({ phase: "effect-before-report", pid: process.pid, runID: context.runID, actionID: context.actionID, attemptID: context.attemptID, receipt });
  } else {
    const record = new FileResources(resourcePath).write("file/one", "content-one");
    await context.saveCheckpoint({ completed: ["file/one"], writeID: record.writeID });
    process.send?.({ phase: "one-file-before-report", pid: process.pid, runID: context.runID, actionID: context.actionID, attemptID: context.attemptID, record });
  }
  await new Promise<void>(() => {});
  return { payload: { kind: "succeeded", value: "unreachable" }, evidence: null, measurements: [] };
}, async reconcile() { throw new Error("original worker must never reconcile"); } }, { create() { return {}; } });
node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
  if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "after", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } };
  return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
} });
await node.start();
await client.client.submit({ requestKey: `t16-${mode}`, agent: agentRef, input: null, config: null });
