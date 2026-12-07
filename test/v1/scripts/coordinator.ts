import { parseArgs } from "node:util"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { Coordinator } from "../src/coordinator.js"
import { startCoordinatorServer } from "../src/network.js"

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    host: { type: "string", default: "127.0.0.1" }, port: { type: "string", default: "4317" },
    db: { type: "string", default: "package/test/v1/.runtime/coordinator.sqlite" },
    "worker-config": { type: "string" }, "lease-ms": { type: "string", default: "30000" },
  } })
  const token = process.env.HARNESS_TOKEN
  if (!token) throw new Error("Set HARNESS_TOKEN to a communication-domain secret")
  const port = Number(values.port); const leaseMs = Number(values["lease-ms"])
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !Number.isInteger(leaseMs) || leaseMs < 100) throw new Error("Invalid port or lease-ms")
  const databasePath = path.resolve(values.db!)
  await mkdir(path.dirname(databasePath), { recursive: true })
  let workerTokens: Record<string, string> | undefined
  if (values["worker-config"]) {
    const decoded: unknown = JSON.parse(await readFile(values["worker-config"], "utf8"))
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded) || !Object.values(decoded).every(value => typeof value === "string" && value.length > 0)) throw new Error("worker-config must map node IDs to nonempty tokens")
    workerTokens = decoded as Record<string, string>
    if (new Set(Object.values(workerTokens)).size !== Object.keys(workerTokens).length || Object.values(workerTokens).includes(token)) throw new Error("Use distinct worker credentials")
  }
  const runtime = new Coordinator(databasePath, { config: { leaseMs } })
  const server = await startCoordinatorServer(runtime, { host: values.host, port, token, workerTokens })
  console.log(JSON.stringify({ event: "coordinator-ready", url: server.url, databasePath }))
  let closing = false
  const close = () => {
    if (closing) return
    closing = true
    const deadline = setTimeout(() => process.exit(1), 3000); deadline.unref()
    void server.close().then(() => { runtime.close(); clearTimeout(deadline) }).catch(error => { console.error(error); process.exitCode = 1 })
  }
  process.once("SIGINT", close); process.once("SIGTERM", close)
}
main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
