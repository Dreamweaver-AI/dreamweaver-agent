import type { ActionRequest, AgentDriver, Fact, Json, Ref } from "../src/contracts.js"
import { check, copy } from "../src/json.js"

/** SDK-like default loop: durable dispatch once, then consume every result or the timeout fact. */
export function sequenceAgent(ref: Ref = { id: "demo", version: "1" }): AgentDriver {
  return {
    ref,
    advance(run, facts, timedOut) {
      if (run.continuation.entry === "start") {
        const input = run.input as { actions?: ActionRequest[]; timeoutMs?: number }
        check(input !== null && Array.isArray(input.actions), "EXPECTED_ACTIONS")
        check(input.actions.length > 0, "EMPTY_ACTIONS")
        return {
          kind: "dispatch", continuation: { entry: "finish", state: null }, actions: copy(input.actions),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        }
      }
      return { kind: "complete", outcome: { kind: timedOut ? "failed" : "succeeded", value: facts as unknown as Json, ...(timedOut ? { reason: "WAIT_TIMEOUT" } : {}) } }
    },
  }
}

export function echoAgent(ref: Ref = { id: "echo", version: "1" }): AgentDriver {
  return { ref, advance: run => ({ kind: "complete", outcome: { kind: "succeeded", value: copy(run.input) } }) }
}

/** A and B are independent runs even if they execute on the same worker. */
export function delegationAgent(ref: Ref = { id: "delegator", version: "1" }): AgentDriver {
  return {
    ref,
    advance(run, facts, timedOut) {
      if (run.continuation.entry === "start") {
        const input = run.input as { target?: Ref; value?: Json; timeoutMs?: number }
        check(input !== null && input.target !== undefined, "EXPECTED_TARGET")
        return {
          kind: "dispatch", actions: [{ key: "delegate", kind: "agent", target: input.target, input: input.value ?? null }],
          continuation: { entry: "finish", state: null }, ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        }
      }
      const fact: Fact | undefined = facts[0]
      return { kind: "complete", outcome: timedOut ? { kind: "failed", value: null, reason: "WAIT_TIMEOUT" } : fact?.outcome ?? { kind: "failed", value: null, reason: "MISSING_RESULT" } }
    },
  }
}
