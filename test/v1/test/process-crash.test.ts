import { deepEqual, equal, ok } from "node:assert/strict"
import { fork, type ChildProcess } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { Coordinator } from "../src/coordinator.js"
import { startCoordinatorServer, RpcClient } from "../src/network.js"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { sequenceAgent } from "../fixtures/agents.js"
import { contentHash, RESOURCE_MARKER, httpEffectCapacity } from "../fixtures/capacities.js"
import { startEffectService } from "../fixtures/effect-service.js"
import { temporary, drain } from "../fixtures/test-utils.js"
import type { ActionRequest, Json } from "../src/contracts.js"

const token = "process-fixture-domain"
interface Message { kind: "ready" | "barrier" | "finished"; pid: number; url?: string; actionID?: string; worked?: boolean }
function start(t: TestContext, input: object) {
  const child = fork(join(__dirname, "../fixtures/crash-worker.ts"), [JSON.stringify(input)], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true, signal: t.signal,
  })
  let diagnostic = "", closed = false
  child.stderr?.on("data", data => { diagnostic = `${diagnostic}${String(data)}`.slice(-8000) })
  const exit = new Promise<void>(resolve => child.once("close", () => { closed = true; resolve() }))
  const message = new Promise<Message>((resolve, reject) => {
    child.once("error", reject)
    child.once("message", value => {
      const data = value as Message & { message?: string }
      if (String(data.kind) === "failed") reject(new Error(data.message))
      else resolve(data)
    })
    child.once("close", () => reject(new Error(`WORKER_CLOSED_BEFORE_MESSAGE: ${diagnostic}`)))
  })
  void message.catch(() => {})
  return { child, message, exit, async stop() { if (!closed) child.kill("SIGKILL"); await exit } }
}
async function prepare(runtime: RpcClient, request: ActionRequest, key: string) {
  const host = new CapacityHost().register({ ref: request.target, validate() {}, execute: async () => null })
  const engine = new Engine(runtime, host, { nodeID: `driver-${key}` }).registerAgent(sequenceAgent())
  await engine.register()
  const run = await runtime.createRun({ id: "demo", version: "1" }, { actions: [request] } as unknown as Json, key)
  await engine.runOne()
  equal((await runtime.listActions(run.id)).length, 1)
  return { run, engine, action: (await runtime.listActions(run.id))[0]! }
}

test("SIGKILL after the first file rename recovers resource evidence without repeating that edit", { timeout: 20_000 }, async t => {
  const directory = temporary(t)
  const root = join(directory, "workspace"); await mkdir(root)
  await writeFile(join(root, RESOURCE_MARKER), "resource-1")
  const files = ["a.txt", "b.txt", "c.txt"].map(path => ({ path, beforeHash: contentHash("before"), content: `after:${path}` }))
  for (const file of files) await writeFile(join(root, file.path), "before")
  const editLog = join(directory, "actual-edits.log")
  let now = 1000
  const coordinator = new Coordinator(join(directory, "coordinator.sqlite"), { clock: () => now, config: { leaseMs: 100 } })
  const server = await startCoordinatorServer(coordinator, { token })
  const workers: ReturnType<typeof start>[] = []
  try {
    const runtime = new RpcClient(server.url, token)
    const { run, engine, action } = await prepare(runtime, { key: "edit", kind: "capacity", target: { id: "files.edit", version: "1" }, input: { root, resourceID: "resource-1", files } }, "files")
    const first = start(t, { mode: "files", phase: "crash", token, url: server.url, editLog }); workers.push(first)
    const barrier = await first.message; equal(barrier.kind, "barrier"); equal(barrier.actionID, action.id)
    equal(await readFile(join(root, "a.txt"), "utf8"), "after:a.txt")
    equal((await runtime.getAction(action.id)).checkpoint, null)
    await first.stop() // Actual process exit, not merely expired lease, proves old writer quiescence.
    now += 101
    const second = start(t, { mode: "files", phase: "recover", token, url: server.url, editLog, oldWriterProvenDead: true }); workers.push(second)
    equal((await second.message).kind, "finished"); await second.exit
    const result = await runtime.getAction(action.id)
    equal(result.outcome?.kind, "succeeded"); equal(result.epoch, 2)
    deepEqual((await readFile(editLog, "utf8")).trim().split("\n"), ["0", "1", "2"])
    for (const file of files) equal(await readFile(join(root, file.path), "utf8"), file.content)
    await drain(() => engine.tick())
    equal((await runtime.getRun(run.id)).result?.kind, "succeeded")
  } finally { for (const worker of workers) await worker.stop(); await server.close(); coordinator.close() }
})

for (const idempotent of [true, false]) test(`SIGKILL after external effect: ${idempotent ? "query reuses real provider receipt" : "opaque provider requires reconciliation"}`, { timeout: 20_000 }, async t => {
  const directory = temporary(t)
  const effects = await startEffectService(join(directory, "provider.sqlite"))
  let now = 1000
  const coordinator = new Coordinator(join(directory, "coordinator.sqlite"), { clock: () => now, config: { leaseMs: 100 } })
  const server = await startCoordinatorServer(coordinator, { token })
  const workers: ReturnType<typeof start>[] = []
  try {
    const runtime = new RpcClient(server.url, token)
    const ref = httpEffectCapacity(effects.url, idempotent).ref
    const { run, engine, action } = await prepare(runtime, { key: "effect", kind: "capacity", target: ref, input: { order: "one" } }, `http-${idempotent}`)
    const first = start(t, { mode: "http", phase: "crash", idempotent, effectURL: effects.url, url: server.url, token }); workers.push(first)
    equal((await first.message).kind, "barrier")
    deepEqual(effects.counts(), { requests: 1, effects: 1 })
    equal((await runtime.getAction(action.id)).outcome, null)
    await first.stop(); now += 101
    const second = start(t, { mode: "http", phase: "recover", idempotent, effectURL: effects.url, url: server.url, token }); workers.push(second)
    equal((await second.message).kind, "finished"); await second.exit
    const result = await runtime.getAction(action.id)
    deepEqual(effects.counts(), { requests: 1, effects: 1 })
    if (idempotent) {
      equal(result.outcome?.kind, "succeeded")
      await drain(() => engine.tick())
      equal((await runtime.getRun(run.id)).result?.kind, "succeeded")
    } else {
      equal(result.outcome, null); ok(result.recoveryReason?.includes("EXTERNAL_OUTCOME_UNKNOWN"))
      equal((await runtime.getRun(run.id)).snapshot?.state, "suspended")
      equal((await runtime.getRun(run.id)).result, null)
    }
  } finally { for (const worker of workers) await worker.stop(); await server.close(); coordinator.close(); await effects.close() }
})

test("SIGKILL of the coordinator preserves accepted requests and durable continuation", { timeout: 20_000 }, async t => {
  const directory = temporary(t), databasePath = join(directory, "authority.sqlite")
  const broker = start(t, { mode: "broker", token, databasePath })
  let reopened: Coordinator | undefined
  let server: Awaited<ReturnType<typeof startCoordinatorServer>> | undefined
  try {
    const ready = await broker.message; equal(ready.kind, "ready"); ok(ready.url)
    const runtime = new RpcClient(ready.url, token)
    const { run, action } = await prepare(runtime, { key: "pending", kind: "capacity", target: { id: "count", version: "1" }, input: null }, "broker-crash")
    equal((await runtime.getAction(action.id)).status, "accepted")
    await broker.stop()
    reopened = new Coordinator(databasePath)
    server = await startCoordinatorServer(reopened, { token })
    const recovered = new RpcClient(server.url, token)
    let effects = 0
    const host = new CapacityHost().register({ ref: { id: "count", version: "1" }, validate() {}, async execute() { effects++; return effects } })
    const engine = new Engine(recovered, host, { nodeID: "new-process" }).registerAgent(sequenceAgent())
    await engine.register(); await drain(() => engine.tick())
    equal((await recovered.getRun(run.id)).result?.kind, "succeeded")
    equal((await recovered.listActions(run.id))[0]!.id, action.id)
    equal(effects, 1)
  } finally { await broker.stop(); await server?.close(); reopened?.close() }
})
