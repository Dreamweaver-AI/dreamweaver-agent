import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../../src/bootstrap.js";
import { StaticAuthentication } from "../../src/message/index.js";
import { agentRef, nodeCredentials } from "./node.js";

const credentials = nodeCredentials();
credentials[0]!.grant.operations.push("client.requestCancel");
const server = await startCoordinator({ databasePath: process.argv[2]!, authentication: new StaticAuthentication(credentials), node: { sessionTTLms: 10_000, assignmentTTLms: 2_000, heartbeatMs: 100, pollMs: 1 } });
async function retryUncertain<T>(label: string, call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await call(); }
    catch (error) {
      if (!(error instanceof HarnessError) || error.info.code !== "TRANSPORT_UNCERTAIN" || attempt >= 4) throw error;
      process.stderr.write(`T16 fixture ${label}: TRANSPORT_UNCERTAIN, retry ${attempt + 1} with the same request identity\n`);
      await new Promise<void>(resolve => setTimeout(resolve, 50));
    }
  }
}
const worker = await retryUncertain("worker handshake", () => connectHarness({ endpoint: server.endpoint, tokenProvider: () => "worker-token" }));
const client = await retryUncertain("client handshake", () => connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" }));
const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
let entered!: () => void;
const driverEntered = new Promise<void>(resolve => { entered = resolve; });
node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() {
  entered(); await new Promise<void>(() => {});
  return { kind: "complete", outcome: { kind: "succeeded", value: "unreachable" }, remainingActions: "cancel" };
} });
await node.start();
const request = { requestKey: "process-cold-cancel", agent: agentRef, input: null, config: null };
const receipt = await retryUncertain("submit", () => client.client.submit(request));
await driverEntered;
process.send?.({ pid: process.pid, runID: receipt.runID });
