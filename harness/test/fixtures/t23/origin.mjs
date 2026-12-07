import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { peer, emit } from "./peer.mjs";

await peer(async config => {
  const session = await connectHarness({ endpoint: config.endpoint, tokenProvider: () => config.token });
  const node = session.createNode({ nodeID: "t23-origin", concurrency: { runs: 1, actions: 1 },
    onError: error => emit("node-error", error) });
  node.registerAgent({ ref: { id: "t23.parent", version: "1" }, validateInput() {}, validateOutput() {},
    advance(input) {
      emit("driver", { frameID: input.frameID, runID: input.run.id, wake: input.wake.kind });
      return input.wake.kind === "start"
        ? { kind: "dispatch", continuation: { entry: "child", state: { fixed: "1" } },
          actions: [{ key: "child", kind: "agent", target: { id: "t23.child", version: "1" },
            input: input.run.input, config: { child: "fixed-1" } }], wait: { all: ["child"] } }
        : { kind: "complete", outcome: input.wake.facts[0].outcome, remainingActions: "cancel" };
    } });
  await node.start();
  return { info: { assembly: ["agent:t23.parent@1"] }, operations: {}, close: () => session.close({ timeoutMs: 2000 }) };
});
