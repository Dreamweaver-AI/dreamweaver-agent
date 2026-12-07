import assert from "node:assert/strict"
import test from "node:test"
import type { ConfirmationDecision, TransitionProposal } from "../../../core/src/confirmation.js"
import { CoreError } from "../../../core/src/errors.js"
import { createRunCore, restoreRunCore } from "../../../core/src/run-core.js"
import type { StartedSnapshot } from "../../../core/src/types.js"
import type { RecoveryPersistence } from "../src/contracts.js"
import { recoverActive, restoreActiveForSuspension, validateActiveSnapshot } from "../src/recovery.js"

const active = (): StartedSnapshot => validateActiveSnapshot({
  runID: "run-1", state: "started", executionToken: "token-original", suspendRequested: false, outcome: null,
}) as StartedSnapshot
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** Simulates the durable coordinator contract, including rejected-operation tombstones. */
class Journal implements RecoveryPersistence {
  proposals = new Map<string, TransitionProposal>()
  decisions = new Map<string, ConfirmationDecision>()
  calls: string[] = []
  mode: "accepted" | "rejected" | "unknown" | "lost" = "accepted"
  prepareBarrier: Promise<void> = Promise.resolve()
  async prepare(proposal: TransitionProposal): Promise<void> {
    this.calls.push(`prepare:${proposal.operationID}`)
    const unfinished = [...this.decisions].find(([, decision]) => decision === "unknown")
    if (unfinished && unfinished[0] !== proposal.operationID) throw new Error("PENDING_OPERATION")
    this.proposals.set(proposal.operationID, clone(proposal))
    if (!this.decisions.has(proposal.operationID)) this.decisions.set(proposal.operationID, "unknown")
    await this.prepareBarrier
  }
  async confirm(proposal: TransitionProposal): Promise<ConfirmationDecision> {
    this.calls.push(`confirm:${proposal.operationID}`)
    assert.deepEqual(this.proposals.get(proposal.operationID), proposal)
    const existing = this.decisions.get(proposal.operationID)
    if (existing !== "unknown") return existing!
    const decision = this.mode === "lost" ? "accepted" : this.mode
    this.decisions.set(proposal.operationID, decision)
    if (this.mode === "lost") throw new Error("RESPONSE_LOST_AFTER_COMMIT")
    return decision
  }
  async decision(operationID: string): Promise<ConfirmationDecision> {
    this.calls.push(`query:${operationID}`)
    return this.decisions.get(operationID) ?? "unknown"
  }
}

function code(expected: string): (error: unknown) => boolean {
  return error => error instanceof CoreError && error.code === expected
}

test("existing Core still rejects active snapshots; bridge reaches a normally restorable suspension", async () => {
  const core = createRunCore("real-run")
  const started = await core.start(async () => "accepted")
  assert.throws(() => restoreRunCore(started), code("INVALID_SNAPSHOT"))
  const journal = new Journal()
  const suspended = await recoverActive(started, journal)
  assert.equal(suspended.state, "suspended")
  assert.equal(suspended.executionToken, null)
  const restored = restoreRunCore(suspended)
  const resumed = await restored.resume(async () => "accepted")
  assert.notEqual(resumed.executionToken, started.executionToken)
  assert.equal(resumed.runID, started.runID)
  assert.throws(() => restoreRunCore(resumed), code("INVALID_SNAPSHOT"))
})

test("strict descriptor validation rejects malformed values without invoking getters", () => {
  let getterCalls = 0
  const getter = { ...active() }
  Object.defineProperty(getter, "runID", { get() { getterCalls++; throw new Error("SHOULD_NOT_RUN") } })
  const nonEnumerable = { ...active() }
  Object.defineProperty(nonEnumerable, "extra", { value: true })
  const symbol = { ...active(), [Symbol("extra")]: true }
  const throwsOnReflect = new Proxy({}, { getPrototypeOf() { throw new Error("PROXY_FAILURE") } })
  for (const value of [null, [], "bad", {}, getter, nonEnumerable, symbol, throwsOnReflect,
    Object.assign(Object.create({ inherited: true }), active()),
    { ...active(), runID: " " }, { ...active(), executionToken: "" },
    { ...active(), state: "suspended" }, { ...active(), suspendRequested: 1 },
    { ...active(), outcome: "failed" }, { ...active(), extra: undefined }]) {
    assert.throws(() => restoreActiveForSuspension(value, new Journal()), code("INVALID_SNAPSHOT"))
  }
  assert.equal(getterCalls, 0)
  const nullPrototype = Object.assign(Object.create(null), active())
  assert.deepEqual(validateActiveSnapshot(nullPrototype), active())
})

test("active values and returned snapshots are isolated; true suspension request is accepted", async () => {
  const input = { ...active(), suspendRequested: true }
  const journal = new Journal()
  const handle = restoreActiveForSuspension(input, journal)
  input.executionToken = "changed" as StartedSnapshot["executionToken"]
  const observed = handle.getSnapshot()
  Object.assign(observed, { runID: "changed", state: "completed" })
  const suspended = await handle.suspend()
  assert.equal(suspended.runID, "run-1")
  assert.equal(suspended.suspendRequested, false)
  assert.equal([...journal.proposals.values()][0]!.before!.executionToken, "token-original")
})

test("prepare is durable before confirm, with a single stable proposal", async () => {
  const journal = new Journal()
  let release!: () => void
  journal.prepareBarrier = new Promise<void>(resolve => { release = resolve })
  const handle = restoreActiveForSuspension(active(), journal)
  const running = handle.suspend()
  await Promise.resolve()
  const pending = handle.getPendingOperation()!
  assert.equal(journal.calls.length, 1)
  assert.equal(journal.calls[0], `prepare:${pending.operationID}`)
  assert.equal(handle.getSnapshot().state, "started")
  Object.assign(pending.after, { state: "completed" })
  release()
  assert.equal((await running).state, "suspended")
  assert.deepEqual(journal.calls, [`prepare:${pending.operationID}`, `confirm:${pending.operationID}`])
  assert.equal(handle.getPendingOperation(), null)
})

test("lost confirmation response is resolved by querying the exact operation without re-execution", async () => {
  const journal = new Journal()
  journal.mode = "lost"
  const handle = restoreActiveForSuspension(active(), journal)
  await assert.rejects(handle.suspend(), code("CONFIRMATION_UNKNOWN"))
  const operation = handle.getPendingOperation()!
  assert.equal(handle.getSnapshot().state, "started")
  await assert.rejects(handle.suspend(), error => code("CONFIRMATION_UNKNOWN")(error) &&
    (error as CoreError).operationID === operation.operationID)
  assert.equal(journal.calls.filter(call => call.startsWith("confirm:")).length, 1)
  assert.equal((await handle.resolve()).state, "suspended")
  assert.equal((await handle.suspend()).state, "suspended")
  assert.equal(journal.calls.filter(call => call.startsWith("prepare:")).length, 1)
})

test("unknown remains blocked and never invents another proposal", async () => {
  const journal = new Journal()
  journal.mode = "unknown"
  const handle = restoreActiveForSuspension(active(), journal)
  await assert.rejects(handle.suspend(), code("CONFIRMATION_UNKNOWN"))
  const operationID = handle.getPendingOperation()!.operationID
  await assert.rejects(handle.resolve(), code("CONFIRMATION_UNKNOWN"))
  await assert.rejects(handle.suspend(), code("CONFIRMATION_UNKNOWN"))
  assert.equal(handle.getPendingOperation()!.operationID, operationID)
  assert.equal(journal.proposals.size, 1)
  assert.equal(journal.calls.filter(call => call.startsWith("confirm:")).length, 1)
})

test("prepared operation can be reconstructed after adapter process loss", async () => {
  const journal = new Journal()
  journal.mode = "lost"
  const first = restoreActiveForSuspension(active(), journal)
  await assert.rejects(first.suspend(), code("CONFIRMATION_UNKNOWN"))
  const persisted = [...journal.proposals.values()][0]!
  const restored = restoreActiveForSuspension(active(), journal, persisted)
  assert.equal(restored.getPendingOperation()!.operationID, persisted.operationID)
  await assert.rejects(restored.suspend(), code("CONFIRMATION_UNKNOWN"))
  assert.equal((await restored.resolve()).state, "suspended")
  assert.equal(journal.calls.filter(call => call.startsWith("confirm:")).length, 1)
})

test("a definitely rejected operation is fenced, allowing a new ID on retry", async () => {
  const journal = new Journal()
  journal.mode = "rejected"
  const handle = restoreActiveForSuspension(active(), journal)
  await assert.rejects(handle.suspend(), code("CONFIRMATION_REJECTED"))
  const rejected = [...journal.proposals.values()][0]!
  assert.equal(handle.getPendingOperation(), null)
  assert.equal(handle.getSnapshot().state, "started")
  journal.mode = "accepted"
  // Even with an accepting policy, the old request cannot commit after rejection.
  assert.equal(await journal.confirm(rejected), "rejected")
  await handle.suspend()
  assert.equal(journal.proposals.size, 2)
  const ids = [...journal.proposals.keys()]
  assert.notEqual(ids[0], ids[1])
})

test("querying a durable rejection clears uncertainty before a new attempt", async () => {
  const journal = new Journal()
  journal.mode = "unknown"
  const handle = restoreActiveForSuspension(active(), journal)
  await assert.rejects(handle.suspend(), code("CONFIRMATION_UNKNOWN"))
  const original = handle.getPendingOperation()!
  journal.decisions.set(original.operationID, "rejected")
  assert.equal((await handle.resolve()).state, "started")
  journal.mode = "accepted"
  await handle.suspend()
  assert.equal(journal.proposals.size, 2)
})

test("concurrent suspend requests serialize and produce one committed handoff", async () => {
  const journal = new Journal()
  const handle = restoreActiveForSuspension(active(), journal)
  const results = await Promise.all(Array.from({ length: 12 }, () => handle.suspend()))
  assert.ok(results.every(result => result.state === "suspended"))
  assert.equal(journal.calls.length, 2)
  assert.equal(journal.proposals.size, 1)
})

test("a lost prepare response preserves its identity without calling confirm", async () => {
  const journal = new Journal()
  journal.prepareBarrier = Promise.reject(new Error("PREPARE_RESPONSE_LOST"))
  // Attach immediately so the deliberately rejected fixture promise cannot be unhandled.
  void journal.prepareBarrier.catch(() => undefined)
  const handle = restoreActiveForSuspension(active(), journal)
  await assert.rejects(handle.suspend(), code("CONFIRMATION_UNKNOWN"))
  assert.equal(journal.proposals.size, 1)
  assert.equal(journal.calls.filter(call => call.startsWith("confirm:")).length, 0)
  const operation = handle.getPendingOperation()!
  journal.decisions.set(operation.operationID, "rejected")
  assert.equal((await handle.resolve()).state, "started")
})

test("invalid pending proposals cannot be used to resolve a different transition", () => {
  const pending: TransitionProposal = { operationID: "operation-1", action: "suspend", before: active(),
    after: { runID: active().runID, state: "suspended", executionToken: null, suspendRequested: false, outcome: null } }
  for (const value of [
    { ...pending, action: "complete" },
    { ...pending, operationID: " " },
    { ...pending, before: { ...active(), executionToken: "wrong" } },
    { ...pending, after: { ...pending.after, runID: "wrong" } },
    { ...pending, extra: true },
  ]) assert.throws(() => restoreActiveForSuspension(active(), new Journal(), value as TransitionProposal), code("INVALID_SNAPSHOT"))
})
