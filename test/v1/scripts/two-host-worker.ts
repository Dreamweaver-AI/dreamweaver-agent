import { hostname } from "node:os"
import { mkdirSync, writeFileSync, appendFileSync, openSync, closeSync, fsyncSync } from "node:fs"
import { access, writeFile, unlink } from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { parseArgs } from "node:util"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { RpcClient } from "../src/network.js"
import { digest } from "../src/json.js"
import type { AgentDriver, Capacity, Json, RuntimeAPI } from "../src/contracts.js"

export const probeAgentRef = { id: "probe.echo", version: "1" }
export const probeCapacityRef = { id: "probe.effect", version: "1" }
interface Receipt { actionID: string; effectID: number; hostname: string; platform: string; pid: number; input: Json }

/** An independent provider ledger, separate from every Harness/coordinator record. */
export class ProbeEffectStore {
  private readonly database: DatabaseSync
  readonly databasePath: string
  readonly logPath: string
  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true })
    this.databasePath = path.join(dataDir, "effects.sqlite")
    this.logPath = path.join(dataDir, "effects.jsonl")
    this.database = new DatabaseSync(this.databasePath)
    this.database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS effects(effect_id INTEGER PRIMARY KEY AUTOINCREMENT, action_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, receipt TEXT NOT NULL);`)
    // JSONL is an observable projection; SQLite is the atomic receipt/effect ledger.
    // Rebuild on startup so a kill between SQLite commit and log append loses no evidence.
    const rows = this.database.prepare("SELECT receipt FROM effects ORDER BY effect_id").all()
    writeFileSync(this.logPath, rows.map(row => String(row.receipt)).join("\n") + (rows.length ? "\n" : ""))
    this.flushLog()
  }
  private flushLog(): void { const fd = openSync(this.logPath, "r+"); try { fsyncSync(fd) } finally { closeSync(fd) } }
  find(actionID: string, input: Json): Receipt | null {
    const row = this.database.prepare("SELECT fingerprint, receipt FROM effects WHERE action_id = ?").get(actionID)
    if (!row) return null
    if (row.fingerprint !== digest(input)) throw new Error("PROVIDER_IDEMPOTENCY_CONFLICT")
    return JSON.parse(String(row.receipt)) as Receipt
  }
  record(actionID: string, input: Json): Receipt {
    this.database.exec("BEGIN IMMEDIATE")
    let receipt: Receipt; let inserted = false
    try {
      const existing = this.find(actionID, input)
      if (existing) receipt = existing
      else {
        const row = this.database.prepare("INSERT INTO effects(action_id, fingerprint, receipt) VALUES (?, ?, '{}')").run(actionID, digest(input))
        receipt = { actionID, effectID: Number(row.lastInsertRowid), hostname: hostname(), platform: process.platform, pid: process.pid, input }
        this.database.prepare("UPDATE effects SET receipt = ? WHERE action_id = ?").run(JSON.stringify(receipt), actionID)
        inserted = true
      }
      this.database.exec("COMMIT")
    } catch (error) { this.database.exec("ROLLBACK"); throw error }
    if (inserted) { appendFileSync(this.logPath, `${JSON.stringify(receipt)}\n`); this.flushLog() }
    return receipt
  }
  count(): number { return Number(this.database.prepare("SELECT count(*) AS n FROM effects").get()!.n) }
  close(): void { this.database.close() }
}

export interface ProbeWorkerOptions {
  nodeID: string; dataDir: string; gateFile?: string; heartbeatMs?: number; pollMs?: number;
  onEvent?: (event: Record<string, unknown>) => void
}
async function exists(file: string): Promise<boolean> { try { await access(file); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error } }
async function gate(options: ProbeWorkerOptions, actionID: string, signal: AbortSignal): Promise<void> {
  if (!options.gateFile || !await exists(options.gateFile)) return
  const marker = `${options.gateFile}.waiting`
  await writeFile(marker, JSON.stringify({ actionID, hostname: hostname(), pid: process.pid, effectCommitted: true }))
  options.onEvent?.({ event: "probe-gated", actionID, gateFile: options.gateFile })
  while (await exists(options.gateFile)) {
    signal.throwIfAborted()
    await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 50))
  }
  await unlink(marker).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error })
}

export function createProbeWorker(runtime: RuntimeAPI, options: ProbeWorkerOptions) {
  const store = new ProbeEffectStore(path.resolve(options.dataDir))
  const seenRuns = new Set<string>()
  const driver: AgentDriver = {
    ref: probeAgentRef,
    advance(run, facts) {
      seenRuns.add(run.id)
      const effect = run.input !== null && !Array.isArray(run.input) && typeof run.input === "object" && run.input.mode === "effect"
      if (effect && run.continuation.entry === "start") return {
        kind: "dispatch", continuation: { entry: "finish", state: null },
        actions: [{ key: "effect", kind: "capacity", target: probeCapacityRef, input: run.input }],
      }
      const metadata: { [key: string]: Json } = { hostname: hostname(), platform: process.platform, pid: process.pid, runID: run.id, input: run.input }
      if (effect) {
        const observed = facts[0]
        if (!observed || observed.outcome.kind !== "succeeded") return { kind: "complete", outcome: observed?.outcome ?? { kind: "failed", value: null, reason: "MISSING_EFFECT_RESULT" } }
        metadata.effect = observed.outcome.value
      }
      return { kind: "complete", outcome: { kind: "succeeded", value: metadata } }
    },
  }
  const capacity: Capacity = {
    ref: probeCapacityRef,
    validate() {},
    async execute(input, context) {
      context.signal.throwIfAborted()
      const receipt = store.record(context.actionID, input)
      options.onEvent?.({ event: "probe-effect", receipt, effects: store.count() })
      await gate(options, context.actionID, context.signal)
      return receipt as unknown as Json
    },
    async reconcile(input, context) {
      const receipt = store.find(context.actionID, input)
      if (!receipt) return { kind: "retry" }
      await gate(options, context.actionID, context.signal)
      return { kind: "completed", output: receipt as unknown as Json }
    },
  }
  const host = new CapacityHost().register(capacity)
  const engine = new Engine(runtime, host, { nodeID: options.nodeID, heartbeatMs: options.heartbeatMs ?? 500, registrationMs: 1000,
    onError: error => options.onEvent?.({ event: "probe-error", message: error instanceof Error ? error.message : String(error) }),
  }).registerAgent(driver)
  return { engine, store, seenRuns, close(): void { engine.stop(); store.close() } }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    url: { type: "string", default: "http://127.0.0.1:4317" }, node: { type: "string" }, "data-dir": { type: "string" },
    "gate-file": { type: "string" }, once: { type: "boolean", default: false },
    "heartbeat-ms": { type: "string", default: "500" }, "poll-ms": { type: "string", default: "50" },
  } })
  const token = process.env.HARNESS_TOKEN
  if (!token || !values.node || !values["data-dir"]) throw new Error("Supply --node, --data-dir and HARNESS_TOKEN")
  const heartbeatMs = Number(values["heartbeat-ms"]); const pollMs = Number(values["poll-ms"])
  if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 1 || !Number.isSafeInteger(pollMs) || pollMs < 1) throw new Error("Invalid worker timing")
  const runtime = new RpcClient(values.url!, token, { timeoutMs: 2000 })
  const output = (event: Record<string, unknown>) => console.log(JSON.stringify(event))
  const worker = createProbeWorker(runtime, { nodeID: values.node, dataDir: values["data-dir"], gateFile: values["gate-file"] ? path.resolve(values["gate-file"]) : undefined, heartbeatMs, pollMs, onEvent: output })
  let stopping = false
  const stop = () => { stopping = true; worker.engine.stop(); const deadline = setTimeout(() => process.exit(0), 3000); deadline.unref() }
  process.once("SIGINT", stop); process.once("SIGTERM", stop)
  try {
    await worker.engine.register()
    output({ event: "probe-ready", nodeID: values.node, hostname: hostname(), platform: process.platform, pid: process.pid, databasePath: worker.store.databasePath })
    while (!stopping) {
      try {
        await worker.engine.tick()
        if (values.once) for (const id of worker.seenRuns) {
          const run = await runtime.getRun(id)
          if (run.result) { output({ event: "probe-result", runID: id, result: run.result }); stopping = true; break }
        }
      } catch (error) { output({ event: "probe-disconnected", message: error instanceof Error ? error.message : String(error) }) }
      if (!stopping) await new Promise(resolve => setTimeout(resolve, pollMs))
    }
  } finally { worker.close() }
}
if (require.main === module) main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
