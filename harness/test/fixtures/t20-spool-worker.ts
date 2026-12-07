import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore } from "./external-effects.js";
import { agentRef, capacityRef } from "./node.js";

const [endpoint, directory, providerPath] = process.argv.slice(2);
const provider = new ExternalEffectStore(providerPath!);
const session = await connectHarness({ endpoint: endpoint!, tokenProvider: () => "worker-token" });
const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 },
  reportSpool: { directory: directory!, maxBytes: 1_000_000 }, onError: error => process.send?.({ error: error.code }) });
node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
  const effect = provider.apply(context.actionID, "performed");
  return { payload: { kind: "failed", error: { code: "EXPECTED", message: "original", details: null } },
    evidence: { receipt: effect.id }, measurements: [{ name: "performed", value: 1, unit: null }] };
} }, { create() { return {}; } });
node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
  actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
await node.start();
process.send?.({ ready: true });
