import { deepEqual, equal, ok, rejects } from "node:assert/strict"
import { test } from "node:test"
import type { ActionRequest, AgentDriver, Decision, Ref, Outcome } from "../src/contracts.js"
import { Coordinator } from "../src/coordinator.js"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { sequenceAgent, delegationAgent, echoAgent } from "../fixtures/agents.js"
import { coordinator, drain } from "../fixtures/test-utils.js"

const target: Ref = { id: "unit", version: "1" }
const agent: Ref = { id: "demo", version: "1" }
const success: Outcome = { kind: "succeeded", value: "done" }
const request = (key = "one"): ActionRequest => ({ key, kind: "capacity", target, input: { text: "hello" } })
async function staged(api: Coordinator, timeoutMs?: number) {
  const host = new CapacityHost().register({ ref: target, validate() {}, execute: async () => "done" })
  const engine = new Engine(api, host, { nodeID: "worker" }).registerAgent(sequenceAgent())
  await engine.register()
  const run = await api.createRun(agent, { actions: [request()] }, "initial")
  if (timeoutMs !== undefined) {
    // Use the same public entry with explicit timeout rather than editing runtime state.
    const timed = await api.createRun(agent, { actions: [request()], timeoutMs }, "timed")
    // The initial run is cancelled so claim selection cannot steal the timed test's step.
    await api.requestCancel(run.id)
    await engine.runOne()
    return { engine, run: timed, action: (await api.listActions(timed.id))[0]! }
  }
  await engine.runOne()
  return { engine, run, action: (await api.listActions(run.id))[0]! }
}

test("admission is durable and repeated root requests cannot change their input", async t => {
  const api = coordinator(t)
  const first = await api.createRun(agent, { value: 1, other: 2 }, "same")
  equal((await api.createRun(agent, { other: 2, value: 1 }, "same")).id, first.id)
  await rejects(api.createRun(agent, { value: 2 }, "same"), /REQUEST_CONFLICT/)
})

test("accepted Action survives before dispatch and a completed Action is never dispatched again", async t => {
  const api = coordinator(t)
  const { engine, run, action } = await staged(api)
  equal(action.status, "accepted")
  equal((await api.getRun(run.id)).snapshot?.state, "suspended")
  await drain(() => engine.tick())
  equal((await api.getRun(run.id)).snapshot?.outcome, "succeeded")
  equal((await api.listActions(run.id)).length, 1)
  equal((await api.getAction(action.id)).epoch, 1)
  equal(await engine.executeOne(), false)
})

test("timeout wins once; later results are recorded without overwriting the terminal Run", async t => {
  let now = 100
  const api = coordinator(t, { clock: () => now })
  const { engine, run, action } = await staged(api, 1)
  const claim = await api.claimAction("worker", [target]); ok(claim)
  now += 2
  const waiting = await api.claimRun("worker", [agent]); ok(waiting); equal(waiting.run.id, run.id); equal(waiting.timedOut, true)
  await api.settleAction(action.id, claim.attempt.lease, success)
  for (const message of await api.pending()) await api.deliver(message.id)
  const active = await api.activateRun(run.id, waiting.lease)
  await api.commitDecision(run.id, waiting.lease, active.revision, { kind: "complete", outcome: { kind: "failed", value: null, reason: "WAIT_TIMEOUT" } })
  const finished = await api.getRun(run.id)
  for (const message of api.persistence.list<{ id: string }>("outbox")) await api.deliver(message.id)
  equal((await api.getRun(run.id)).revision, finished.revision)
  equal((await api.getAction(action.id)).outcome?.kind, "succeeded")
  equal(await engine.runOne(), false)
})

test("a committed result wins the wait even when timeout processing runs afterward", async t => {
  let now = 10
  const api = coordinator(t, { clock: () => now })
  const { run, action } = await staged(api, 1)
  const claim = await api.claimAction("worker", [target]); ok(claim)
  await api.settleAction(action.id, claim.attempt.lease, success)
  for (const message of await api.pending()) await api.deliver(message.id)
  now += 2
  const ready = await api.claimRun("worker", [agent]); ok(ready)
  equal(ready.run.id, run.id); equal(ready.timedOut, false); equal(ready.facts.length, 1)
})

test("an early fact remains available for a later continuation waiting for that Action", async t => {
  const api = coordinator(t)
  const driver: AgentDriver = { ref: agent, advance(run) {
    if (run.continuation.entry === "start") return { kind: "dispatch", continuation: { entry: "second", state: null }, actions: [request("a"), request("b")], waitFor: ["a"] }
    throw new Error("test advances later continuation explicitly")
  } }
  const engine = new Engine(api, new CapacityHost().register({ ref: target, validate() {}, execute: async () => "done" }), { nodeID: "worker" }).registerAgent(driver)
  await engine.register(); await api.register("executor", [], [target])
  const run = await api.createRun(agent, null, "early")
  await engine.runOne()
  const actions = await api.listActions(run.id)
  const a = actions.find(item => item.request.key === "a")!, b = actions.find(item => item.request.key === "b")!
  for (let i = 0; i < 2; i++) {
    const claim = await api.claimAction("executor", [target]); ok(claim)
    await api.settleAction(claim.action.id, claim.attempt.lease, success)
  }
  await api.deliver(`result:${b.id}`)
  equal(await api.claimRun("worker", [agent]), null)
  await api.deliver(`result:${a.id}`)
  const claim = await api.claimRun("worker", [agent]); ok(claim)
  const active = await api.activateRun(run.id, claim.lease)
  await api.commitDecision(run.id, claim.lease, active.revision, { kind: "dispatch", continuation: { entry: "finish", state: null }, actions: [], waitFor: [b.id] })
  const next = await api.claimRun("worker", [agent]); ok(next)
  deepEqual(next.facts.map(fact => fact.actionID), [b.id])
})

test("Cancel delivered before Invoke leaves a durable tombstone and no receiving Run", async t => {
  const api = coordinator(t)
  const engine = new Engine(api, new CapacityHost(), { nodeID: "caller" }).registerAgent(delegationAgent())
  await engine.register()
  const run = await api.createRun({ id: "delegator", version: "1" }, { target: { id: "echo", version: "1" }, value: "hi" }, "cancel-first")
  await engine.runOne()
  const action = (await api.listActions(run.id))[0]!
  await api.requestCancel(run.id)
  await api.deliver(`cancel:${action.id}`)
  await api.deliver(`invoke:${action.id}`)
  equal((await api.getAction(action.id)).remoteRunID, null)
  equal((await api.getRun(run.id)).result?.kind, "cancelled")
})

test("parent cancellation outbox survives the parent and cancels an already accepted child", async t => {
  const api = coordinator(t)
  const caller = new Engine(api, new CapacityHost(), { nodeID: "caller" }).registerAgent(delegationAgent())
  await caller.register()
  const run = await api.createRun({ id: "delegator", version: "1" }, { target: { id: "echo", version: "1" }, value: null }, "child")
  await caller.runOne()
  const action = (await api.listActions(run.id))[0]!
  await api.deliver(`invoke:${action.id}`)
  const remote = (await api.getAction(action.id)).remoteRunID; ok(remote)
  await api.requestCancel(run.id)
  equal((await api.getRun(run.id)).result?.kind, "cancelled")
  await api.deliver(`cancel:${action.id}`)
  equal((await api.getRun(remote)).result?.kind, "cancelled")
  for (const envelope of await api.pending()) await api.deliver(envelope.id)
  equal((await api.getRun(run.id)).result?.kind, "cancelled")
})

test("recursive Agent IDs use independent Runs and terminate at the shared finite budget", async t => {
  const api = coordinator(t, { config: { maxActions: 3, maxDepth: 8 } })
  const ref = { id: "recursive", version: "1" }
  const recursive: AgentDriver = { ref, advance: run => run.continuation.entry === "start"
    ? { kind: "dispatch", continuation: { entry: "finish", state: null }, actions: [{ key: "next", kind: "agent", target: ref, input: null }] }
    : { kind: "complete", outcome: success } }
  const engine = new Engine(api, new CapacityHost(), { nodeID: "recursive" }).registerAgent(recursive)
  await engine.register()
  const root = await api.createRun(ref, null, "recursive")
  await drain(() => engine.tick())
  equal((await api.getRun(root.id)).actionCount, 3)
  equal((await api.listActions()).length, 3)
  const runs = api.persistence.list<{ recoveryReason: string | null }>("run")
  equal(runs.length, 4)
  ok(runs.some(run => run.recoveryReason !== null))
})

test("version adoption changes defaults and rollback without mutating admitted Action versions", async t => {
  const api = coordinator(t)
  const { action } = await staged(api)
  await api.adopt("capacity", { id: target.id, version: "2" }, "evaluation-2 passed")
  equal((await api.resolveVersion("capacity", target.id)).version, "2")
  equal((await api.getAction(action.id)).request.target.version, "1")
  await api.adopt("capacity", target, "rollback: regression observed")
  deepEqual(await api.resolveVersion("capacity", target.id), target)
  await rejects(api.adopt("capacity", target, ""), /VALIDATION_REQUIRED/)
})
