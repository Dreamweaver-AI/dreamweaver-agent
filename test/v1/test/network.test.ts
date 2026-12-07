import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { startCoordinatorServer, RpcClient, RpcError } from "../src/network.js"
import { Coordinator } from "../src/coordinator.js"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { sequenceAgent, echoAgent } from "../fixtures/agents.js"
import { startEffectService } from "../fixtures/effect-service.js"
import type { RuntimeAPI } from "../src/contracts.js"

function stub(implementations: Record<string, (...args: unknown[]) => unknown> = {}): RuntimeAPI {
  return new Proxy({} as RuntimeAPI, { get: (_target, key) => async (...args: unknown[]) => implementations[String(key)]?.(...args) ?? null })
}
async function rpc(url: string, method: string, args: unknown[], token = "domain") {
  return fetch(`${url}/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ method, args }) })
}

test("RPC authenticates, validates allowlisted methods and limits request bodies", async () => {
  let calls = 0
  const server = await startCoordinatorServer(stub({ register: () => { calls++ } }), { token: "domain", maximumBytes: 4096 })
  try {
    const unauthorized = await rpc(server.url, "pending", [], "wrong")
    assert.equal(unauthorized.status, 401)
    for (const method of ["constructor", "close", "__proto__", "toString"]) assert.equal((await rpc(server.url, method, [])).status, 404)
    assert.equal((await rpc(server.url, "register", ["node", [{ id: "echo" }], []])).status, 400)
    assert.equal((await rpc(server.url, "register", ["node", [], [], "extra"])).status, 400)
    assert.equal((await rpc(server.url, "createRun", [{ id: "a", version: "1" }, "x".repeat(8192), "request"])).status, 413)
    assert.equal(calls, 0)
    await new RpcClient(server.url, "domain").register("node", [{ id: "echo", version: "1" }], [])
    assert.equal(calls, 1)
  } finally { await server.close() }
})

test("worker credentials bind owner fields and cannot approve recovery or evolution", async () => {
  let owner = ""
  const server = await startCoordinatorServer(stub({ claimRun: value => { owner = value as string } }), { token: "domain", workerTokens: { alice: "alice-secret" } })
  try {
    const alice = new RpcClient(server.url, "alice-secret")
    await alice.claimRun("alice", [])
    assert.equal(owner, "alice")
    await assert.rejects(alice.claimRun("bob", []), error => error instanceof RpcError && error.code === "OWNER_MISMATCH")
    await assert.rejects(alice.saveCheckpoint("action", { owner: "bob", epoch: 1, expiresAt: 1000 }, null), /OWNER_MISMATCH/)
    await assert.rejects(alice.adopt("capacity", { id: "tool", version: "2" }, "approved"), /ADMIN_REQUIRED/)
    await assert.rejects(alice.retryRun("run", 1, "approved"), /ADMIN_REQUIRED/)
    await assert.rejects(alice.resolveAction("action", 1, { kind: "retry" }, "approved"), /ADMIN_REQUIRED/)
  } finally { await server.close() }
})

test("RPC preserves protocol errors and reports an unavailable commit as uncertain", async () => {
  const server = await startCoordinatorServer(stub({ getRun: () => { throw new Error("NOT_FOUND:run:missing") } }), { token: "domain" })
  const client = new RpcClient(server.url, "domain", { timeoutMs: 1000 })
  try { await assert.rejects(client.getRun("missing"), error => error instanceof RpcError && error.code === "NOT_FOUND") }
  finally { await server.close() }
  await assert.rejects(client.createRun({ id: "echo", version: "1" }, null, "lost"), error => error instanceof RpcError && error.code === "TRANSPORT_UNCERTAIN")
})

test("two TCP workers complete one remote Run after coordinator restart and duplicate delivery", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-network-"))
  const databasePath = path.join(directory, "coordinator.sqlite")
  let coordinator = new Coordinator(databasePath)
  let server = await startCoordinatorServer(coordinator, { token: "domain" })
  const engines: Engine[] = []
  try {
    const firstClient = new RpcClient(server.url, "domain")
    const firstWorker = new Engine(firstClient, new CapacityHost(), { nodeID: "caller" }).registerAgent(sequenceAgent())
    engines.push(firstWorker)
    await firstWorker.register()
    const root = await firstClient.createRun({ id: "demo", version: "1" }, { actions: [{ key: "remote", kind: "agent", target: { id: "echo", version: "1" }, input: { value: 42 } }] }, "durable-call")
    await firstWorker.runOne()
    const before = await firstClient.listActions(root.id)
    assert.equal(before.length, 1)
    firstWorker.stop()
    await server.close(); coordinator.close()
    await assert.rejects(firstClient.getRun(root.id), /Coordinator response unavailable/)
    coordinator = new Coordinator(databasePath)
    server = await startCoordinatorServer(coordinator, { token: "domain" })
    const callerClient = new RpcClient(server.url, "domain")
    const receiverClient = new RpcClient(server.url, "domain")
    const caller = new Engine(callerClient, new CapacityHost(), { nodeID: "caller" }).registerAgent(sequenceAgent())
    const receiver = new Engine(receiverClient, new CapacityHost(), { nodeID: "receiver" }).registerAgent(echoAgent())
    engines.push(caller, receiver)
    await caller.register(); await receiver.register()
    const invoke = (await callerClient.pending()).find(envelope => envelope.message.type === "Invoke")
    assert.ok(invoke)
    await callerClient.deliver(invoke.id); await receiverClient.deliver(invoke.id)
    for (let iteration = 0; iteration < 12; iteration++) {
      await caller.tick(); await receiver.tick()
      if ((await callerClient.getRun(root.id)).result) break
    }
    const completed = await callerClient.getRun(root.id)
    assert.equal(completed.result?.kind, "succeeded")
    const actions = await callerClient.listActions(root.id)
    assert.equal(actions.length, 1)
    assert.equal(actions[0]!.id, before[0]!.id)
    assert.deepEqual(actions[0]!.outcome, { kind: "succeeded", value: { value: 42 } })
    assert.ok(actions[0]!.remoteRunID)
    const child = await receiverClient.getRun(actions[0]!.remoteRunID!)
    assert.equal(child.parentActionID, actions[0]!.id)
    const retry = await receiverClient.createRun({ id: "demo", version: "1" }, { actions: [{ key: "remote", kind: "agent", target: { id: "echo", version: "1" }, input: { value: 42 } }] }, "durable-call")
    assert.equal(retry.id, root.id)
  } finally {
    for (const engine of engines) engine.stop()
    await server.close(); coordinator.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("independent provider persists effects across response loss and restart", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-provider-"))
  const databasePath = path.join(directory, "provider.sqlite")
  let service = await startEffectService(databasePath)
  try {
    const invoke = (url: string, endpoint: string, body: unknown, drop = false) => fetch(`${url}/${endpoint}`, { method: "POST", headers: { "content-type": "application/json", ...(drop ? { "x-fixture-drop-response": "1" } : {}) }, body: JSON.stringify(body) })
    await assert.rejects(invoke(service.url, "idempotent", { key: "a", payload: { modified: 1 } }, true))
    assert.deepEqual(service.counts(), { requests: 1, effects: 1 })
    await service.close()
    service = await startEffectService(databasePath)
    const saved = await fetch(`${service.url}/idempotent?key=a`).then(response => response.json())
    const retry = await invoke(service.url, "idempotent", { key: "a", payload: { modified: 1 } }).then(response => response.json())
    assert.deepEqual(retry, saved)
    assert.deepEqual(service.counts(), { requests: 2, effects: 1 })
    assert.equal((await invoke(service.url, "idempotent", { key: "a", payload: { modified: 2 } })).status, 409)
    await assert.rejects(invoke(service.url, "opaque", { payload: "effect" }, true))
    assert.deepEqual(service.counts(), { requests: 4, effects: 2 })
    await invoke(service.url, "opaque", { payload: "effect" })
    assert.deepEqual(service.counts(), { requests: 5, effects: 3 })
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }) }
})

test("lost Result delivery response is queried and retransmitted without a second continuation", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-result-loss-"))
  const coordinator = new Coordinator(path.join(directory, "coordinator.sqlite"))
  let gateID: string | null = null
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  // Block only the response: the receiver transaction has already committed.
  const api = new Proxy(coordinator, {
    get(target, key) {
      if (key === "deliver") return async (id: string) => {
        await target.deliver(id)
        if (id === gateID) { gateID = null; await barrier }
      }
      const member = Reflect.get(target, key, target) as unknown
      return typeof member === "function" ? member.bind(target) : member
    },
  })
  const server = await startCoordinatorServer(api, { token: "domain" })
  const client = new RpcClient(server.url, "domain")
  const lossyClient = new RpcClient(server.url, "domain", { timeoutMs: 100 })
  const caller = new Engine(client, new CapacityHost(), { nodeID: "caller" }).registerAgent(sequenceAgent())
  const receiver = new Engine(new RpcClient(server.url, "domain"), new CapacityHost(), { nodeID: "receiver" }).registerAgent(echoAgent())
  try {
    await caller.register(); await receiver.register()
    const run = await client.createRun({ id: "demo", version: "1" }, { actions: [{ key: "remote", kind: "agent", target: { id: "echo", version: "1" }, input: 7 }] }, "response-loss")
    await caller.runOne(); await caller.pump(); await receiver.runOne()
    const result = (await client.pending()).find(envelope => envelope.message.type === "Result")
    assert.ok(result)
    gateID = result.id
    await assert.rejects(lossyClient.deliver(result.id), error => error instanceof RpcError && error.code === "TRANSPORT_UNCERTAIN")
    const action = (await client.listActions(run.id))[0]!
    assert.deepEqual(action.outcome, { kind: "succeeded", value: 7 })
    await client.deliver(result.id)
    await caller.runOne()
    const terminal = await client.getRun(run.id)
    assert.equal(terminal.result?.kind, "succeeded")
    await client.deliver(result.id)
    assert.equal(await caller.runOne(), false)
    assert.equal((await client.getRun(run.id)).revision, terminal.revision)
  } finally {
    release(); caller.stop(); receiver.stop()
    await server.close(); coordinator.close(); await rm(directory, { recursive: true, force: true })
  }
})
