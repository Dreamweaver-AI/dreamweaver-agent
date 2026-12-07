import { randomUUID } from "node:crypto"
import { confirmTransition, type TransitionProposal } from "../../../core/src/confirmation.js"
import { CoreError } from "../../../core/src/errors.js"
import { restoreSnapshot, suspendSnapshot } from "../../../core/src/transitions.js"
import type { ExecutionToken, ResumedSnapshot, RunID, StartedSnapshot, SuspendedSnapshot } from "../../../core/src/types.js"
import type { RecoveryPersistence } from "./contracts.js"

type ActiveSnapshot = StartedSnapshot | ResumedSnapshot
export type RecoverySnapshot = ActiveSnapshot | SuspendedSnapshot

export interface RecoveryHandle {
  getSnapshot(): RecoverySnapshot
  getPendingOperation(): TransitionProposal | null
  suspend(): Promise<SuspendedSnapshot>
  /** Query the recorded operation; never sends confirm again. */
  resolve(): Promise<RecoverySnapshot>
}

const fields = ["runID", "state", "executionToken", "suspendRequested", "outcome"] as const

/** Validate data descriptors once, without invoking user getters or coercions. */
function descriptors(value: unknown, names: readonly string[]): PropertyDescriptorMap {
  let data: PropertyDescriptorMap | undefined
  try {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const prototype: unknown = Object.getPrototypeOf(value)
      if (prototype === Object.prototype || prototype === null) data = Object.getOwnPropertyDescriptors(value)
    }
  } catch (cause) {
    throw new CoreError("INVALID_SNAPSHOT", "Unable to inspect recovery data.", { cause })
  }
  if (!data || Reflect.ownKeys(data).length !== names.length || !names.every(name =>
    Object.hasOwn(data, name) && Object.hasOwn(data[name]!, "value"))) {
    throw new CoreError("INVALID_SNAPSHOT", "Recovery data must contain exactly the expected own data fields.")
  }
  return data
}

/** This is an experimental Harness seam, not an expansion of restoreRunCore. */
export function validateActiveSnapshot(value: unknown): ActiveSnapshot {
  const data = descriptors(value, fields)
  const runID: unknown = data.runID!.value
  const state: unknown = data.state!.value
  const executionToken: unknown = data.executionToken!.value
  const suspendRequested: unknown = data.suspendRequested!.value
  const outcome: unknown = data.outcome!.value
  if (typeof runID !== "string" || !runID.trim() ||
      (state !== "started" && state !== "resumed") ||
      typeof executionToken !== "string" || !executionToken.trim() ||
      typeof suspendRequested !== "boolean" || outcome !== null) {
    throw new CoreError("INVALID_SNAPSHOT", "Recovery requires a valid active five-field snapshot.")
  }
  return { runID: runID as RunID, state, executionToken: executionToken as ExecutionToken, suspendRequested, outcome }
}

function copyProposal(proposal: TransitionProposal): TransitionProposal {
  return { operationID: proposal.operationID, action: proposal.action,
    before: proposal.before === null ? null : { ...proposal.before }, after: { ...proposal.after } }
}

function validatePending(value: unknown, before: ActiveSnapshot, after: SuspendedSnapshot): TransitionProposal {
  const data = descriptors(value, ["operationID", "action", "before", "after"])
  const operationID: unknown = data.operationID!.value
  const previous = validateActiveSnapshot(data.before!.value)
  const next = restoreSnapshot(data.after!.value)
  if (typeof operationID !== "string" || !operationID.trim() || data.action!.value !== "suspend" ||
      !fields.every(field => previous[field] === before[field] && next[field] === after[field])) {
    throw new CoreError("INVALID_SNAPSHOT", "Pending operation does not match this recovery suspension.")
  }
  return { operationID, action: "suspend", before: previous, after: next }
}

/**
 * Caller must first acquire/fence recovery ownership and reconcile the authoritative
 * snapshot. prepare and confirm must both check that ownership. Rejected means a
 * durable fence prevents even a delayed confirm from committing this operation.
 *
 * Pass the original prepared proposal after a process restart. Persistence must
 * forbid another pending operation for the same Run until the old one is decided.
 */
export function restoreActiveForSuspension(
  value: unknown,
  persistence: RecoveryPersistence,
  pendingProposal?: TransitionProposal,
): RecoveryHandle {
  const active = validateActiveSnapshot(value)
  const candidate = suspendSnapshot(active, active.executionToken)
  let snapshot: RecoverySnapshot = active
  let pending = pendingProposal === undefined ? null : validatePending(pendingProposal, active, candidate)
  let queue: Promise<unknown> = Promise.resolve()

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work)
    queue = result.then(() => undefined, () => undefined)
    return result
  }
  function unknown(cause?: unknown): CoreError {
    return new CoreError("CONFIRMATION_UNKNOWN", "Recovery handoff is unresolved; query the original operation.", {
      operationID: pending?.operationID, ...(cause === undefined ? {} : { cause }),
    })
  }
  return {
    getSnapshot: () => ({ ...snapshot }),
    getPendingOperation: () => pending === null ? null : copyProposal(pending),
    suspend: () => serial(async () => {
      if (snapshot.state === "suspended") return { ...snapshot }
      if (pending !== null) throw unknown()
      const proposal: TransitionProposal = { operationID: randomUUID(), action: "suspend", before: active, after: candidate }
      // Save identity in memory before calling potentially reentrant external code.
      pending = proposal
      try {
        await persistence.prepare(copyProposal(proposal))
      } catch (cause) {
        // prepare may have committed before its response was lost. Do not invent a new ID.
        throw unknown(cause)
      }
      try {
        await confirmTransition(proposal, current => persistence.confirm(current))
      } catch (error) {
        if (error instanceof CoreError && error.code === "CONFIRMATION_REJECTED") {
          pending = null
          throw error
        }
        throw unknown(error)
      }
      snapshot = candidate
      pending = null
      return { ...candidate }
    }),
    resolve: () => serial(async () => {
      if (pending === null) throw new CoreError("INVALID_TRANSITION", "There is no unresolved recovery operation.")
      let decision: unknown
      try { decision = await persistence.decision(pending.operationID) }
      catch (cause) { throw unknown(cause) }
      if (decision !== "accepted" && decision !== "rejected") throw unknown()
      if (decision === "accepted") snapshot = candidate
      pending = null
      return { ...snapshot }
    }),
  }
}

/** One-shot helper; uncertainty is surfaced rather than automatically retried. */
export async function recoverActive(value: unknown, persistence: RecoveryPersistence): Promise<SuspendedSnapshot> {
  return restoreActiveForSuspension(value, persistence).suspend()
}
