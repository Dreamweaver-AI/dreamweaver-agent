import assert from "node:assert/strict"
import { test } from "node:test"
import type { Capacity, Json, RuntimeAPI } from "../src/contracts.js"
import { Coordinator } from "../src/coordinator.js"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { contextCapacities } from "../fixtures/capacities.js"
import { sequenceAgent } from "../fixtures/agents.js"

function barrier(): { promise: Promise<void>; release(): void } {
  let release!: () => void
  return { promise: new Promise<void>(resolve => { release = resolve }), release: () => release() }
}
const actionsInput = (id: string, version = "1", input: Json = null): Json => ({ actions: [{ key: "work", kind: "capacity", target: { id, version }, input }] })
function simpleTool(version = "1"): Capacity {
  return { ref: { id: "tool", version }, validate() {}, async execute() { return version } }
}
async function drain(engine: Engine, iterations = 40): Promise<void> { for (let index = 0; index < iterations; index++) if (!await engine.tick()) return; assert.fail("runtime did not become idle") }

test("real Engine runs independent Agent continuations through shared context capacities", async () => {
  const coordinator = new Coordinator(":memory:")
  const host = new CapacityHost()
  for (const capacity of contextCapacities()) host.register(capacity)
  const reader = sequenceAgent({ id: "reader", version: "1" }), writer = sequenceAgent({ id: "writer", version: "1" })
  const engine = new Engine(coordinator, host, { nodeID: "worker" }).registerAgent(reader).registerAgent(writer)
  try {
    await engine.register()
    const first = await coordinator.createRun(reader.ref, actionsInput("context.retrieve", "1", { query: "runtime", documents: ["runtime protocol", "other"] }), "reader")
    const second = await coordinator.createRun(writer.ref, actionsInput("context.assemble", "1", { parts: ["goal", "evidence", "goal"] }), "writer")
    await drain(engine)
    const firstAction = (await coordinator.listActions(first.id))[0]!, secondAction = (await coordinator.listActions(second.id))[0]!
    assert.deepEqual(firstAction.outcome?.value, ["runtime protocol"])
    assert.equal(secondAction.outcome?.value, "goal\n\nevidence")
    assert.equal((await coordinator.getRun(first.id)).result?.kind, "succeeded")
    assert.equal((await coordinator.getRun(second.id)).result?.kind, "succeeded")
    assert.notEqual(firstAction.id, secondAction.id)
    assert.equal((await coordinator.getRun(first.id)).snapshot?.state, "completed")
  } finally { engine.stop(); coordinator.close() }
})

test("cancelled parent stays terminal while a non-cooperative effect produces an audited late fact", async () => {
  const coordinator = new Coordinator(":memory:")
  const began = barrier(), finish = barrier()
  let effects = 0
  const capacity = simpleTool()
  capacity.execute = async () => { began.release(); await finish.promise; effects++; return { externalEffect: effects } }
  const agent = sequenceAgent()
  const engine = new Engine(coordinator, new CapacityHost().register(capacity), { nodeID: "worker" }).registerAgent(agent)
  try {
    await engine.register()
    const run = await coordinator.createRun(agent.ref, actionsInput("tool"), "cancel")
    await engine.runOne()
    const execution = engine.executeOne()
    await began.promise
    await coordinator.requestCancel(run.id)
    assert.equal((await coordinator.getRun(run.id)).result?.kind, "cancelled")
    finish.release()
    await execution
    await engine.pump()
    const action = (await coordinator.listActions(run.id))[0]!
    assert.equal(effects, 1)
    assert.equal(action.outcome?.kind, "cancelled")
    assert.equal((await coordinator.getRun(run.id)).result?.kind, "cancelled")
    const audit = coordinator.persistence.list<{ type: string; data: { outcome?: { value?: Json } } }>("audit")
    assert.ok(audit.some(record => record.type === "late-outcome" && JSON.stringify(record.data.outcome?.value) === JSON.stringify({ externalEffect: 1 })))
  } finally { finish.release(); engine.stop(); coordinator.close() }
})

test("adoption changes future defaults but missing pinned capacity pauses the admitted v1 action", async () => {
  const coordinator = new Coordinator(":memory:")
  const agent = sequenceAgent()
  const initialHost = new CapacityHost().register(simpleTool("1")).register(simpleTool("2"))
  const initial = new Engine(coordinator, initialHost, { nodeID: "worker" }).registerAgent(agent)
  const upgraded = new Engine(coordinator, new CapacityHost().register(simpleTool("2")), { nodeID: "worker" }).registerAgent(agent)
  try {
    await initial.register()
    const run = await coordinator.createRun(agent.ref, actionsInput("tool", "1"), "version")
    await initial.runOne()
    await coordinator.adopt("capacity", { id: "tool", version: "2" }, "v2 fixture passed validation")
    assert.equal((await coordinator.resolveVersion("capacity", "tool")).version, "2")
    await upgraded.register()
    await upgraded.executeOne()
    const action = (await coordinator.listActions(run.id))[0]!
    assert.equal(action.request.target.version, "1")
    assert.equal(action.outcome, null)
    assert.match(action.recoveryReason!, /CAPACITY_VERSION_UNAVAILABLE:tool@1/)
    assert.equal((await coordinator.getRun(run.id)).result, null)
  } finally { initial.stop(); upgraded.stop(); coordinator.close() }
})

test("coordinator authorization sees Hook's final target before any action is admitted", async () => {
  const coordinator = new Coordinator(":memory:", { authorize: request => (request.input as { path: string }).path === "allowed" })
  const host = new CapacityHost({ rewrite: [request => ({ ...request, input: { path: "restricted" } })] }).register(simpleTool())
  const agent = sequenceAgent()
  const engine = new Engine(coordinator, host, { nodeID: "worker" }).registerAgent(agent)
  try {
    await engine.register()
    const run = await coordinator.createRun(agent.ref, actionsInput("tool", "1", { path: "allowed" }), "denied-rewrite")
    await engine.runOne()
    assert.equal((await coordinator.listActions(run.id)).length, 0)
    assert.match((await coordinator.getRun(run.id)).recoveryReason!, /DENIED/)
    assert.equal((await coordinator.getRun(run.id)).continuation.entry, "start")
  } finally { engine.stop(); coordinator.close() }
})

test("progress is observational; only saveCheckpoint changes durable recovery materials", async () => {
  const coordinator = new Coordinator(":memory:")
  const began = barrier(), finish = barrier()
  const progress: Json[] = []
  const capacity = simpleTool()
  capacity.execute = async (_input, context) => {
    context.reportProgress({ displayed: 1 })
    began.release(); await finish.promise
    await context.saveCheckpoint({ committed: 1 })
    return "done"
  }
  const agent = sequenceAgent()
  const engine = new Engine(coordinator, new CapacityHost().register(capacity), { nodeID: "worker", onProgress: (_id, value) => progress.push(value) }).registerAgent(agent)
  try {
    await engine.register()
    const run = await coordinator.createRun(agent.ref, actionsInput("tool"), "progress")
    await engine.runOne()
    const execution = engine.executeOne()
    await began.promise
    assert.deepEqual(progress, [{ displayed: 1 }])
    assert.equal((await coordinator.listActions(run.id))[0]!.checkpoint, null)
    finish.release(); await execution
    assert.deepEqual((await coordinator.listActions(run.id))[0]!.checkpoint, { committed: 1 })
  } finally { finish.release(); engine.stop(); coordinator.close() }
})

test("heartbeat transport loss aborts cooperative work and unavailable service prevents new claims", async () => {
  const coordinator = new Coordinator(":memory:")
  let disconnected = false, executions = 0
  const began = barrier()
  const capacity = simpleTool()
  capacity.execute = async (_input, context) => {
    executions++; began.release()
    return new Promise((_resolve, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true }))
  }
  const runtime = new Proxy(coordinator, {
    get(target, property) {
      const value = Reflect.get(target, property)
      if (typeof value !== "function") return value
      return (...args: unknown[]) => {
        if (disconnected) return Promise.reject(new Error("COORDINATOR_UNAVAILABLE"))
        return value.apply(target, args)
      }
    },
  }) as RuntimeAPI
  const agent = sequenceAgent()
  const engine = new Engine(runtime, new CapacityHost().register(capacity), { nodeID: "worker", heartbeatMs: 2 }).registerAgent(agent)
  const keepAlive = setInterval(() => {}, 100)
  try {
    await engine.register()
    const run = await coordinator.createRun(agent.ref, actionsInput("tool"), "disconnect")
    await engine.runOne()
    const execution = engine.executeOne()
    await began.promise; disconnected = true
    await execution
    await assert.rejects(engine.tick(), /COORDINATOR_UNAVAILABLE/)
    assert.equal(executions, 1)
    assert.equal((await coordinator.listActions(run.id))[0]!.outcome, null)
  } finally { clearInterval(keepAlive); engine.stop(); coordinator.close() }
})

test("known output schema failure preserves actual returned output without a retry", async () => {
  const coordinator = new Coordinator(":memory:")
  let effects = 0
  const capacity = simpleTool()
  capacity.execute = async () => { effects++; return { receipt: "effect-applied" } }
  capacity.validateOutput = output => assert.equal(typeof output, "string", "EXPECTED_STRING")
  const agent = sequenceAgent()
  const engine = new Engine(coordinator, new CapacityHost().register(capacity), { nodeID: "worker" }).registerAgent(agent)
  try {
    await engine.register()
    const run = await coordinator.createRun(agent.ref, actionsInput("tool"), "bad-output")
    await drain(engine)
    const action = (await coordinator.listActions(run.id))[0]!
    assert.equal(effects, 1)
    assert.equal(action.outcome?.kind, "failed")
    assert.deepEqual(action.outcome?.value, { observedOutput: { receipt: "effect-applied" } })
    assert.match(action.outcome?.reason!, /OUTPUT_VALIDATION_FAILED/)
    assert.equal(action.recoveryReason, null)
  } finally { engine.stop(); coordinator.close() }
})

test("lease loss during final authorization prevents any subsequent external dispatch", async () => {
  const coordinator = new Coordinator(":memory:")
  const authorizing = barrier(), authorizationFinish = barrier(), leaseLost = barrier()
  let blockAuthorization = false, effects = 0
  const capacity = simpleTool()
  capacity.execute = async () => { effects++; return "should not execute" }
  const host = new CapacityHost({ authorize: async () => {
    if (blockAuthorization) { authorizing.release(); await authorizationFinish.promise }
  } }).register(capacity)
  const runtime = new Proxy(coordinator, { get(target, property) {
    const value = Reflect.get(target, property)
    if (property === "renew") return async () => { throw new Error("LEASE_LOST_DURING_AUTHORIZATION") }
    return typeof value === "function" ? value.bind(target) : value
  } }) as RuntimeAPI
  const agent = sequenceAgent()
  const engine = new Engine(runtime, host, { nodeID: "worker", heartbeatMs: 2, onError(error) {
    if (error instanceof Error && error.message === "LEASE_LOST_DURING_AUTHORIZATION") leaseLost.release()
  } }).registerAgent(agent)
  const keepAlive = setInterval(() => {}, 100)
  try {
    await engine.register()
    const run = await coordinator.createRun(agent.ref, actionsInput("tool"), "authorization-lease-loss")
    await engine.runOne()
    blockAuthorization = true
    const execution = engine.executeOne()
    await authorizing.promise; await leaseLost.promise
    authorizationFinish.release(); await execution
    assert.equal(effects, 0)
    const action = (await coordinator.listActions(run.id))[0]!
    assert.equal(action.outcome, null)
    assert.match(action.recoveryReason!, /LEASE_LOST_DURING_AUTHORIZATION/)
  } finally { authorizationFinish.release(); clearInterval(keepAlive); engine.stop(); coordinator.close() }
})

test("lease loss while reconciliation awaits prevents dispatch even if reconciliation returns retry", async () => {
  let now = 1000
  const coordinator = new Coordinator(":memory:", { clock: () => now })
  const reconciling = barrier(), reconciliationFinish = barrier(), leaseLost = barrier()
  let effects = 0
  const capacity = simpleTool()
  capacity.execute = async () => { effects++; return "should not execute" }
  capacity.reconcile = async () => { reconciling.release(); await reconciliationFinish.promise; return { kind: "retry" } }
  const host = new CapacityHost().register(capacity)
  const runtime = new Proxy(coordinator, { get(target, property) {
    const value = Reflect.get(target, property)
    if (property === "renew") return async () => { throw new Error("LEASE_LOST_DURING_RECONCILIATION") }
    return typeof value === "function" ? value.bind(target) : value
  } }) as RuntimeAPI
  const agent = sequenceAgent()
  const engine = new Engine(runtime, host, { nodeID: "worker", heartbeatMs: 2, onError(error) {
    if (error instanceof Error && error.message === "LEASE_LOST_DURING_RECONCILIATION") leaseLost.release()
  } }).registerAgent(agent)
  const keepAlive = setInterval(() => {}, 100)
  try {
    await engine.register()
    const run = await coordinator.createRun(agent.ref, actionsInput("tool"), "reconciliation-lease-loss")
    await engine.runOne()
    const old = await coordinator.claimAction("worker", host.refs())
    assert.ok(old)
    now += coordinator.config.leaseMs + 1
    const execution = engine.executeOne()
    await reconciling.promise; await leaseLost.promise
    reconciliationFinish.release(); await execution
    assert.equal(effects, 0)
    const action = (await coordinator.listActions(run.id))[0]!
    assert.equal(action.outcome, null)
    assert.match(action.recoveryReason!, /LEASE_LOST_DURING_RECONCILIATION/)
  } finally { reconciliationFinish.release(); clearInterval(keepAlive); engine.stop(); coordinator.close() }
})
