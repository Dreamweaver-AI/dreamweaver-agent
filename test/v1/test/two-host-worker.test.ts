import test from "node:test"
import assert from "node:assert/strict"
import { hostname } from "node:os"
import os from "node:os"
import path from "node:path"
import { access, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { Coordinator } from "../src/coordinator.js"
import { Engine } from "../src/engine.js"
import { CapacityHost } from "../src/capacity-host.js"
import { RpcClient, startCoordinatorServer } from "../src/network.js"
import { sequenceAgent } from "../fixtures/agents.js"
import { createProbeWorker, ProbeEffectStore, probeAgentRef } from "../scripts/two-host-worker.js"

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try { await access(file); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Probe did not reach gate: ${file}`)
}

test("portable TCP probe reports its execution host and gates after independent effect commit", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-two-host-probe-"))
  const coordinator = new Coordinator(path.join(directory, "coordinator.sqlite"))
  const server = await startCoordinatorServer(coordinator, { token: "probe-fixture" })
  const runtime = new RpcClient(server.url, "probe-fixture")
  const gateFile = path.join(directory, "hold-effect")
  const remote = createProbeWorker(new RpcClient(server.url, "probe-fixture"), { nodeID: "probe-remote", dataDir: path.join(directory, "provider"), gateFile, heartbeatMs: 50, pollMs: 10 })
  const caller = new Engine(runtime, new CapacityHost(), { nodeID: "probe-local" }).registerAgent(sequenceAgent())
  let inFlight: Promise<boolean> | null = null
  try {
    await caller.register(); await remote.engine.register()
    const normal = await runtime.createRun({ id: "demo", version: "1" }, { actions: [{ key: "echo", kind: "agent", target: probeAgentRef, input: { greeting: "probe" } }] }, "probe-normal")
    for (let i = 0; i < 8 && !(await runtime.getRun(normal.id)).result; i++) { await caller.tick(); await remote.engine.tick() }
    const normalAction = (await runtime.listActions(normal.id))[0]!
    const metadata = normalAction.outcome?.value as { hostname: string; platform: string; pid: number; runID: string; input: unknown }
    assert.equal(metadata.hostname, hostname()); assert.equal(metadata.platform, process.platform); assert.equal(metadata.pid, process.pid)
    assert.equal(metadata.runID, normalAction.remoteRunID)
    assert.deepEqual(metadata.input, { greeting: "probe" })
    assert.equal(remote.store.count(), 0)

    await writeFile(gateFile, "hold")
    const input = { actions: [{ key: "effect", kind: "agent" as const, target: probeAgentRef, input: { mode: "effect", payload: "one durable effect" } }] }
    const gated = await runtime.createRun({ id: "demo", version: "1" }, input, "probe-gated")
    await caller.runOne(); await caller.pump()
    inFlight = remote.engine.tick()
    await waitForFile(`${gateFile}.waiting`)
    const marker = JSON.parse(await readFile(`${gateFile}.waiting`, "utf8")) as { actionID: string; effectCommitted: boolean }
    assert.equal(marker.effectCommitted, true)
    assert.equal(remote.store.count(), 1)
    assert.equal((await runtime.getAction(marker.actionID)).outcome, null)
    assert.equal((await runtime.getRun(gated.id)).result, null)
    await unlink(gateFile); await inFlight; inFlight = null
    for (let i = 0; i < 8 && !(await runtime.getRun(gated.id)).result; i++) { await caller.tick(); await remote.engine.tick() }
    assert.equal((await runtime.getRun(gated.id)).result?.kind, "succeeded")
    assert.equal((await runtime.createRun({ id: "demo", version: "1" }, input, "probe-gated")).id, gated.id)
    assert.equal(remote.store.count(), 1)
    const receipts = (await readFile(remote.store.logPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { actionID: string })
    assert.equal(receipts.length, 1); assert.equal(receipts[0]!.actionID, marker.actionID)
  } finally {
    await unlink(gateFile).catch(() => undefined)
    if (inFlight) await inFlight.catch(() => undefined)
    caller.stop(); remote.close(); await server.close(); coordinator.close(); await rm(directory, { recursive: true, force: true })
  }
})

test("probe provider reuses its durable receipt after reopening instead of repeating effects", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-probe-provider-"))
  let store = new ProbeEffectStore(directory)
  try {
    const receipt = store.record("stable-action", { payload: 1 })
    store.close(); store = new ProbeEffectStore(directory)
    assert.deepEqual(store.find("stable-action", { payload: 1 }), receipt)
    assert.deepEqual(store.record("stable-action", { payload: 1 }), receipt)
    assert.equal(store.count(), 1)
    assert.throws(() => store.record("stable-action", { payload: 2 }), /PROVIDER_IDEMPOTENCY_CONFLICT/)
    assert.equal((await readFile(store.logPath, "utf8")).trim().split("\n").length, 1)
  } finally { store.close(); await rm(directory, { recursive: true, force: true }) }
})
