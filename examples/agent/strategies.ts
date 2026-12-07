import type { Decision, Json } from "@dreamweaver_ai/agent/harness";
import type { StrategyDefinition } from "@dreamweaver_ai/agent";
import type { ModelResult } from "@dreamweaver_ai/agent/model";

const complete = (value: Json): Decision => ({ kind: "complete", outcome: { kind: "succeeded", value }, remainingActions: "cancel" });
export const contextPreview: StrategyDefinition = { ref: { id: "example.context-preview", version: "1" }, create(env) {
  const context = env.capabilities.context;
  if (!context || context.contract.id !== "dw.context.messages" || context.contract.version !== "1") throw new Error("Incompatible context binding");
  return { ref: env.agent, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "context", state: null }, actions: [{ key: "context:0", kind: "capacity", target: context.target, config: context.config, input: input.run.input }], wait: { all: ["context:0"] } };
    if (input.wake.kind === "timeout") return { kind: "complete", remainingActions: "cancel", outcome: { kind: "failed", error: { code: "AGENT_WAIT_TIMEOUT", message: "Context wait timed out", details: null } } };
    return { kind: "complete", remainingActions: "cancel", outcome: input.wake.facts[0]!.outcome };
  } };
} };
// A complete replacement for the default tool loop: durable read -> one model
// decision -> durable append. The persisted read Fact is carried forward.
export const remember: StrategyDefinition = { ref: { id: "example.remember", version: "1" }, create(env) {
  if (!env.model || env.capabilities.memory?.contract.id !== "example.memory.entries" || env.capabilities.memory.contract.version !== "1") throw new Error("Incompatible remember bindings");
  const memory = env.capabilities.memory;
  return { ref: env.agent, validateInput(input) { if (typeof input !== "string") throw new Error("Expected text"); }, validateOutput() {}, advance(input) {
    const dispatch = (phase: string, key: string, target: typeof memory.target, value: Json, config: Json, state: Json = null): Decision => ({ kind: "dispatch", continuation: { entry: phase, state }, actions: [{ key, kind: "capacity", target, input: value, config }], wait: { all: [key] } });
    if (input.wake.kind === "start") return dispatch("read", "memory:read", memory.target, { op: "read" }, memory.config);
    if (input.wake.kind === "timeout") return { kind: "complete", remainingActions: "cancel", outcome: { kind: "failed", error: { code: "AGENT_WAIT_TIMEOUT", message: "Composition wait timed out", details: null } } };
    const fact = input.wake.facts[0]!;
    if (fact.outcome.kind !== "succeeded") return { kind: "complete", remainingActions: "cancel", outcome: fact.outcome };
    if (input.continuation.entry === "read") return dispatch("model", "model:0", env.model!, { instructions: "Answer briefly using the supplied memory if relevant.", messages: [{ role: "user", content: [{ type: "text", text: JSON.stringify({ task: input.run.input, memory: fact.outcome.value }) }] }], tools: [], output: { kind: "text" }, providerState: null }, null, fact.outcome.value);
    if (input.continuation.entry === "model") {
      const model = fact.outcome.value as unknown as ModelResult;
      if (model.finish !== "stop") return { kind: "complete", remainingActions: "cancel", outcome: { kind: "failed", error: { code: "MODEL_INCOMPLETE", message: "Composition needs a complete answer", details: { finish: model.finish } } } };
      return dispatch("write", "memory:append", memory.target, { op: "append", value: { task: input.run.input, answer: fact.outcome.value } }, memory.config, { memory: input.continuation.state, answer: fact.outcome.value });
    }
    return complete({ ...(input.continuation.state as Record<string, Json>), receipt: fact.outcome.value });
  } };
} };

export const delegate: StrategyDefinition = { ref: { id: "example.delegate", version: "1" }, create(env) {
  if (!env.delegates.child) throw new Error("Missing child delegate");
  return { ref: env.agent, validateInput(input) { if (typeof input !== "string") throw new Error("Expected text"); }, validateOutput() {}, advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "child", state: null }, actions: [{ key: "child:0", kind: "agent", target: env.delegates.child!, input: input.run.input, config: null }], wait: { all: ["child:0"] } };
    if (input.wake.kind === "timeout") return { kind: "complete", remainingActions: "cancel", outcome: { kind: "failed", error: { code: "AGENT_WAIT_TIMEOUT", message: "Child wait timed out", details: null } } };
    return { kind: "complete", remainingActions: "cancel", outcome: input.wake.facts[0]!.outcome };
  } };
} };
