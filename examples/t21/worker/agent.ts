import type { AgentDriver, Json } from "@dreamweaver_ai/agent/harness";

export function text(value: Json): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new Error("Expected 1–200 characters of text");
}

// The Driver only orchestrates. It never opens a connection to the effect service.
export const textAgent: AgentDriver = {
  ref: { id: "t21.text-agent", version: "1" },
  validateInput: text,
  validateOutput: text,
  advance({ run, continuation, wake }) {
    if (continuation.entry === "start") {
      return {
        kind: "dispatch", continuation: { entry: "finish", state: { actionKey: "process" } },
        actions: [{ key: "process", kind: "capacity", target: { id: "t21.process-text",
          ...(run.config && typeof run.config === "object" && !Array.isArray(run.config) && typeof run.config.capacityVersion === "string"
            ? { version: run.config.capacityVersion } : {}) }, input: run.input, config: {} }],
        wait: { all: ["process"], timeoutMs: 60_000 },
      };
    }
    const fact = wake.kind === "start" ? undefined : wake.facts.find(item => item.actionKey === "process");
    return {
      kind: "complete", remainingActions: "cancel",
      outcome: fact?.outcome ?? { kind: "failed", error: { code: "TEXT_WAIT_TIMEOUT", message: "No committed processing result before the deadline", details: { wake: wake.kind } } },
    };
  },
};
