import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Coordinator } from "../src/coordinator.js"
import { startCoordinatorServer, RpcClient } from "../src/network.js"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { sequenceAgent, echoAgent } from "../fixtures/agents.js"
import { refKey } from "../src/contracts.js"
import type { Ref } from "../src/contracts.js"

test("capacity identity cannot alias a different pinned ID/version across delimiters", async () => {
  const registered: Ref = { id: "x@y", version: "1" }
  const requested: Ref = { id: "x", version: "y@1" }
  assert.notEqual(refKey(registered), refKey(requested), "identity encoding must be unambiguous")
  const host = new CapacityHost().register({ ref: registered, validate() {}, async execute() { return "wrong identity" } })
  assert.throws(() => host.resolve(requested), error => error instanceof Error && "code" in error && error.code === "CAPACITY_VERSION_UNAVAILABLE")
})

test("stale RPC writes cannot replace a newly claimed Action; late outcome stays audit-only", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-stale-rpc-"))
  let now = 1000
  const coordinator = new Coordinator(path.join(directory, "coordinator.sqlite"), { clock: () => now, config: { leaseMs: 100, registrationMs: 10_000 } })
  const server = await startCoordinatorServer(coordinator, { token: "domain", workerTokens: { first: "secret-1", second: "secret-2" } })
  const first = new RpcClient(server.url, "secret-1")
  const second = new RpcClient(server.url, "secret-2")
  const capacity: Ref = { id: "tool", version: "1" }
  const driver = sequenceAgent()
  const caller = new Engine(first, new CapacityHost().register({ ref: capacity, validate() {}, async execute() { return null } }), { nodeID: "first" }).registerAgent(driver)
  try {
    await caller.register(); await second.register("second", [], [capacity])
    const root = await first.createRun(driver.ref, { actions: [{ key: "edit", kind: "capacity", target: capacity, input: null }] }, "stale-action")
    await caller.runOne()
    const old = await first.claimAction("first", [capacity]); assert.ok(old)
    now += 101
    const current = await second.claimAction("second", [capacity]); assert.ok(current)
    assert.ok(current.attempt.lease.epoch > old.attempt.lease.epoch)
    await assert.rejects(first.saveCheckpoint(old.action.id, old.attempt.lease, "stale"), /STALE_LEASE/)
    await assert.rejects(first.pauseAction(old.action.id, old.attempt.lease, "stale"), /STALE_LEASE/)
    await assert.rejects(first.renew("action", old.action.id, old.attempt.lease), /STALE_LEASE/)
    await assert.rejects(first.settleAction(old.action.id, old.attempt.lease, { kind: "succeeded", value: "old" }), /STALE_LEASE/)
    assert.equal((await second.getAction(current.action.id)).outcome, null)
    await second.saveCheckpoint(current.action.id, current.attempt.lease, "current")
    await second.settleAction(current.action.id, current.attempt.lease, { kind: "succeeded", value: "new" })
    const action = await first.getAction(current.action.id)
    assert.equal(action.checkpoint, "current")
    assert.deepEqual(action.outcome, { kind: "succeeded", value: "new" })
    const audits = coordinator.persistence.list<{ type: string; data: { outcome?: { value: string } } }>("audit")
    assert.ok(audits.some(record => record.type === "late-outcome" && record.data.outcome?.value === "old"))
    await caller.pump(); await caller.runOne()
    assert.equal((await first.getRun(root.id)).result?.kind, "succeeded")
  } finally { caller.stop(); await server.close(); coordinator.close(); await rm(directory, { recursive: true, force: true }) }
})

test("Cancel after remote completion preserves child success and cannot reopen the cancelled parent", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-cancel-result-"))
  const coordinator = new Coordinator(path.join(directory, "coordinator.sqlite"))
  const server = await startCoordinatorServer(coordinator, { token: "domain" })
  const api = new RpcClient(server.url, "domain")
  const caller = new Engine(api, new CapacityHost(), { nodeID: "caller" }).registerAgent(sequenceAgent())
  const receiver = new Engine(new RpcClient(server.url, "domain"), new CapacityHost(), { nodeID: "receiver" }).registerAgent(echoAgent())
  try {
    await caller.register(); await receiver.register()
    const parent = await api.createRun({ id: "demo", version: "1" }, { actions: [{ key: "remote", kind: "agent", target: { id: "echo", version: "1" }, input: "external work succeeded" }] }, "late-cancel")
    await caller.runOne()
    const invoke = (await api.pending()).find(message => message.message.type === "Invoke"); assert.ok(invoke)
    await api.deliver(invoke.id); await api.deliver(invoke.id)
    await receiver.runOne()
    const action = (await api.listActions(parent.id))[0]!
    const child = await api.getRun(action.remoteRunID!)
    assert.deepEqual(child.result, { kind: "succeeded", value: "external work succeeded" })
    const result = (await api.pending()).find(message => message.message.type === "Result"); assert.ok(result)
    await api.requestCancel(parent.id)
    const cancel = (await api.pending()).find(message => message.message.type === "Cancel"); assert.ok(cancel)
    await api.deliver(cancel.id); await api.deliver(result.id)
    const terminal = await api.getRun(parent.id)
    assert.equal(terminal.result?.kind, "cancelled")
    assert.deepEqual((await api.getRun(child.id)).result, child.result)
    assert.equal((await api.getRun(child.id)).revision, child.revision)
    assert.equal((await api.getAction(action.id)).outcome?.kind, "cancelled")
    const evidence = coordinator.persistence.list<{ type: string; data: { outcome?: { value: string } } }>("audit")
    assert.ok(evidence.some(record => record.type === "late-remote-outcome" && record.data.outcome?.value === "external work succeeded"))
    await api.deliver(invoke.id); await api.deliver(cancel.id); await api.deliver(result.id)
    await api.requestCancel(parent.id)
    assert.equal((await api.getRun(parent.id)).revision, terminal.revision)
    assert.equal((await api.getRun(child.id)).revision, child.revision)
  } finally { caller.stop(); receiver.stop(); await server.close(); coordinator.close(); await rm(directory, { recursive: true, force: true }) }
})

test("cancelled orphan action remains explicitly reconcilable after its worker lease expires", async () => {
  let now = 1000
  const coordinator = new Coordinator(":memory:", { clock: () => now, config: { leaseMs: 100, registrationMs: 10_000 } })
  const server = await startCoordinatorServer(coordinator, { token: "domain" })
  const api = new RpcClient(server.url, "domain")
  const target = { id: "opaque", version: "1" }
  const caller = new Engine(api, new CapacityHost().register({ ref: target, validate() {}, async execute() { throw new Error("must not execute") } }), { nodeID: "worker" }).registerAgent(sequenceAgent())
  try {
    await caller.register()
    const parent = await api.createRun({ id: "demo", version: "1" }, { actions: [{ key: "effect", kind: "capacity", target, input: null }] }, "cancel-orphan")
    await caller.runOne()
    const lost = await api.claimAction("worker", [target]); assert.ok(lost)
    await api.requestCancel(parent.id)
    now += 101
    assert.equal(await api.claimAction("worker", [target]), null, "cancellation must not retry the external operation")
    const orphan = await api.getAction(lost.action.id)
    assert.ok(orphan.recoveryReason)
    assert.equal(orphan.outcome, null)
    await api.resolveAction(orphan.id, orphan.revision, { kind: "result", outcome: { kind: "cancelled", value: null, reason: "Provider reconciled after old process stopped" } }, "Verified old writer stopped and provider state inspected")
    assert.equal((await api.getAction(orphan.id)).outcome?.kind, "cancelled")
    assert.equal((await api.getRun(parent.id)).result?.kind, "cancelled")
    await assert.rejects(api.settleAction(orphan.id, lost.attempt.lease, { kind: "succeeded", value: "late" }), /STALE_LEASE/)
  } finally { caller.stop(); await server.close(); coordinator.close() }
})
