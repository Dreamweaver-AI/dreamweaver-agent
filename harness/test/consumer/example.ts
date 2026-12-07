import { connectHarness, type SubmitRequest } from "@dreamweaver_ai/agent/harness";
export async function example(): Promise<void> {
  const session = await connectHarness({
    endpoint: "http://127.0.0.1:4317",
    tokenProvider: () => "replace-with-host-supplied-test-token",
  });
  const node = session.createNode({ nodeID: "example-node", concurrency: { runs: 1, actions: 1 } });

  node.registerCapacity({
    ref: { id: "test.echo", version: "1" },
    validateInput() {},
    validateOutput() {},
    async execute(input) {
      return {
        payload: { kind: "succeeded", value: input }, evidence: null,
        measurements: [{ name: "test.calls", value: 1, unit: "call" }],
      };
    },
    async reconcile() {
      return {
        payload: { kind: "retryable" },
        evidence: { reason: "pure echo has no external effect" }, measurements: [],
      };
    },
  }, { create: () => null });

  node.registerAgent({
    ref: { id: "test.agent", version: "1" },
    validateInput() {},
    validateOutput() {},
    advance({ continuation, run, wake }) {
      if (continuation.entry === "start") {
        return {
          kind: "dispatch", continuation: { entry: "finish", state: null },
          actions: [{ key: "echo", kind: "capacity", target: { id: "test.echo", version: "1" }, input: run.input, config: null }],
          wait: { all: ["echo"], timeoutMs: 30_000 },
        };
      }
      if (wake.kind === "results") {
        return { kind: "complete", outcome: wake.facts[0].outcome, remainingActions: "cancel" };
      }
      return {
        kind: "complete", remainingActions: "cancel",
        outcome: { kind: "failed", error: { code: "WAIT_TIMEOUT", message: "echo did not finish in time", details: null } },
      };
    },
  });

  await node.start();
  // Persist this key in the calling application and reuse it if the response is lost.
  const request: SubmitRequest = {
    requestKey: "example-run-1", agent: { id: "test.agent", version: "1" },
    input: { message: "hello" }, config: null,
  };
  const receipt = await session.client.submit(request);
  const snapshot = await session.client.getRun({ runID: receipt.runID });
  // snapshot may still be running; query again or inspect its actions/history.
  void snapshot;
  await node.stop({ mode: "drain", timeoutMs: 30_000 });
  await session.close();
}

// @ts-expect-error Core execution tokens are not SDK exports.
import type { ExecutionToken } from "@dreamweaver_ai/agent/harness";
// @ts-expect-error Internal storage is blocked by the package export map.
import type { CoordinatorStore } from "@dreamweaver_ai/agent/harness/persistence";
// @ts-expect-error JSON normalization is an internal boundary helper.
import { canonicalJson } from "@dreamweaver_ai/agent/harness";
// @ts-expect-error RPC validators are not public SDK exports.
import { validateRPCRequest } from "@dreamweaver_ai/agent/harness";
// @ts-expect-error Error factories stay in the private shared contract.
import { harnessError } from "@dreamweaver_ai/agent/harness";
