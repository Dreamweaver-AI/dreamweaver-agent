import { randomUUID } from "node:crypto"
import { parseArgs } from "node:util"
import { RpcClient } from "../src/network.js"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { sequenceAgent, echoAgent } from "../fixtures/agents.js"
import { contextCapacities } from "../fixtures/capacities.js"

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    node: { type: "string" }, url: { type: "string", default: "http://127.0.0.1:4317" },
    role: { type: "string", default: "all" }, "poll-ms": { type: "string", default: "100" },
    submit: { type: "boolean", default: false }, "request-key": { type: "string" },
    "exit-on-result": { type: "boolean", default: false }, "heartbeat-ms": { type: "string", default: "5000" },
  } })
  const token = process.env.HARNESS_TOKEN
  if (!values.node || !token) throw new Error("Supply --node and set HARNESS_TOKEN (worker-specific or domain credential)")
  if (!["caller", "echo", "all"].includes(values.role!)) throw new Error("role must be caller, echo, or all")
  const pollMs = Number(values["poll-ms"]); const heartbeatMs = Number(values["heartbeat-ms"])
  if (!Number.isInteger(pollMs) || pollMs < 1 || !Number.isInteger(heartbeatMs) || heartbeatMs < 1) throw new Error("Invalid poll-ms or heartbeat-ms")
  const runtime = new RpcClient(values.url!, token)
  const host = new CapacityHost()
  if (values.role !== "echo") for (const capacity of contextCapacities()) host.register(capacity)
  const engine = new Engine(runtime, host, { nodeID: values.node, heartbeatMs, onError: error => console.error(JSON.stringify({ event: "worker-error", message: error instanceof Error ? error.message : String(error) })) })
  if (values.role !== "echo") engine.registerAgent(sequenceAgent())
  if (values.role !== "caller") engine.registerAgent(echoAgent())
  await engine.register()
  let stopping = false
  const stop = () => { stopping = true; engine.stop(); const deadline = setTimeout(() => process.exit(0), 2500); deadline.unref() }
  process.once("SIGINT", stop); process.once("SIGTERM", stop)
  console.log(JSON.stringify({ event: "worker-ready", nodeID: values.node, role: values.role }))
  let submittedID: string | null = null
  if (values.submit) {
    if (values.role === "echo") throw new Error("Use caller or all role with --submit")
    const requestKey = values["request-key"] ?? `cli:${randomUUID()}`
    const run = await runtime.createRun({ id: "demo", version: "1" }, {
      actions: [{ key: "remote-echo", kind: "agent", target: { id: "echo", version: "1" }, input: { greeting: "Hello from another Agent", sender: values.node } }],
      timeoutMs: 120_000,
    }, requestKey)
    submittedID = run.id
    console.log(JSON.stringify({ event: "submitted", runID: run.id, requestKey }))
  }
  while (!stopping) {
    try {
      await engine.tick()
      if (submittedID) {
        const run = await runtime.getRun(submittedID)
        if (run.result) {
          console.log(JSON.stringify({ event: "result", runID: run.id, result: run.result }))
          submittedID = null
          if (values["exit-on-result"]) { engine.stop(); break }
        }
      }
    } catch (error) { console.error(JSON.stringify({ event: "connection-unavailable", message: error instanceof Error ? error.message : String(error) })) }
    if (!stopping) await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}
main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
