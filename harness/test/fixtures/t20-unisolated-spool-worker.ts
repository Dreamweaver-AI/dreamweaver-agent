import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore } from "./external-effects.js";
import { agentRef, capacityRef } from "./node.js";

const [endpoint, directory, providerPath] = process.argv.slice(2), provider = new ExternalEffectStore(providerPath!);
const session = await connectHarness({ endpoint: endpoint!, tokenProvider: () => "worker-token" });
const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, reportSpool: { directory: directory!, maxBytes: 1_000_000 },
  onError: error => process.send?.({ event: "error", code: error.code, disposition: error.disposition }) });
node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
  provider.apply(context.actionID, "once");
  const value = { payload: { kind: "succeeded" as const, value: "original" }, evidence: null, measurements: [] };
  const original = Object.getOwnPropertyDescriptors;
  Object.getOwnPropertyDescriptors = ((item: object) => { if (item === value) { Object.getOwnPropertyDescriptors = original; throw new RangeError("injected snapshot failure"); } return original(item); }) as typeof original;
  setImmediate(() => { value.payload.value = "changed"; process.send?.({ event: "mutated", actionID: context.actionID, attemptID: context.attemptID }); });
  return value;
} }, { create() { return {}; } });
node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
  actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
await node.start(); process.send?.({ event: "ready" });
