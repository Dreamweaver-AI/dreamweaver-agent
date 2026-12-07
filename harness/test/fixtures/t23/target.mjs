import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { peer, emit, identity } from "./peer.mjs";

await peer(async config => {
  const session = await connectHarness({ endpoint: config.endpoint, tokenProvider: () => config.token });
  const policy = { ref: { id: "t23.target-policy", version: "1" }, authorize(request, context) {
    return ["t23.child", "t23.effect"].includes(request.target.id) && context.config.fixed === "policy-1";
  } };
  const node = session.createNode({ nodeID: config.nodeID ?? "t23-target", concurrency: { runs: 1, actions: 1 },
    policies: config.noPolicy ? [] : [{ ref: policy.ref, config: { fixed: "policy-1" } }], onError: error => emit("node-error", error) });
  if (!config.noPolicy) node.registerPolicy(policy);
  node.registerAgent({ ref: { id: "t23.child", version: "1" }, validateInput() {}, validateOutput() {},
    advance(input) {
      emit("driver", { frameID: input.frameID, runID: input.run.id, wake: input.wake.kind });
      return input.wake.kind === "start"
        ? { kind: "dispatch", continuation: { entry: "effect", state: { fixed: "1" } },
          actions: [{ key: "effect", kind: "capacity", target: { id: "t23.effect", version: "1" },
            input: input.run.input, config: { fixed: "capacity-1" } }], wait: { all: ["effect"] } }
        : { kind: "complete", outcome: input.wake.facts[0].outcome, remainingActions: "cancel" };
    } });
  node.registerCapacity({ ref: { id: "t23.effect", version: "1" }, validateInput() {}, validateOutput() {},
    async execute(input, context) {
      context.signal.addEventListener("abort", () => emit("context-aborted", { actionID: context.actionID, attemptID: context.attemptID }), { once: true });
      const writer = { attemptID: context.attemptID, epoch: context.attemptNumber, pid: process.pid };
      const response = await fetch(`${config.provider}/effects`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: context.actionID, value: input, writer }), signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error("Provider rejected effect");
      const receipt = await response.json();
      emit("effect", { actionID: context.actionID, attemptID: context.attemptID, receipt, executor: identity() });
      return { payload: { kind: "succeeded", value: input }, evidence: { receipt }, measurements: [] };
    },
    async reconcile(_input, context) {
      emit("reconcile", { actionID: context.actionID, attemptID: context.attemptID });
      const response = await fetch(`${config.provider}/records`, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error("Provider query failed");
      const records = await response.json();
      const receipt = records.effects.find(value => value.key === context.actionID);
      return { payload: receipt ? { kind: "settled", result: { kind: "succeeded", value: receipt.value } }
        : { kind: "unresolved", reason: { code: "NO_EXTERNAL_PROOF", message: "Absence does not authorize retry", details: null } },
        evidence: receipt ?? null, measurements: [] };
    } }, { create: () => null });
  await node.start();
  return { info: { assembly: ["agent:t23.child@1", "capacity:t23.effect@1", ...(config.noPolicy ? [] : ["policy:t23.target-policy@1"])] },
    operations: {}, close: () => session.close({ timeoutMs: 2000 }) };
});
