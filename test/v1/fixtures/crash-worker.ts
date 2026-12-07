import { appendFile } from "node:fs/promises"
import { Coordinator } from "../src/coordinator.js"
import { startCoordinatorServer, RpcClient } from "../src/network.js"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { recoverableFileEditor, httpEffectCapacity } from "./capacities.js"

interface Input {
  mode: "broker" | "files" | "http";
  phase?: "crash" | "recover"; url?: string; databasePath?: string;
  effectURL?: string; idempotent?: boolean; editLog?: string; token: string;
  nodeID?: string; oldWriterProvenDead?: boolean;
}
async function send(value: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => process.send!(value, error => error ? reject(error) : resolve()))
}
async function barrier(value: unknown): Promise<never> {
  await send(value)
  return new Promise<never>(() => {})
}
async function main(): Promise<void> {
  const input = JSON.parse(process.argv[2]!) as Input
  // Keep a gated fixture alive until the parent explicitly terminates it.
  process.on("message", () => {})
  if (input.mode === "broker") {
    const coordinator = new Coordinator(input.databasePath!)
    const server = await startCoordinatorServer(coordinator, { token: input.token })
    await send({ kind: "ready", url: server.url, pid: process.pid })
    return
  }
  const host = new CapacityHost()
  if (input.mode === "files") host.register(recoverableFileEditor({
    verifyQuiescent: () => input.oldWriterProvenDead === true,
    afterFile: async (index, context) => {
      await appendFile(input.editLog!, `${index}\n`)
      if (input.phase === "crash") await barrier({ kind: "barrier", actionID: context.actionID, pid: process.pid })
    },
  }))
  else {
    const capacity = httpEffectCapacity(input.effectURL!, input.idempotent)
    const execute = capacity.execute.bind(capacity)
    host.register({ ...capacity, execute: async (value, context) => {
      const result = await execute(value, context)
      if (input.phase === "crash") await barrier({ kind: "barrier", actionID: context.actionID, pid: process.pid })
      return result
    } })
  }
  const engine = new Engine(new RpcClient(input.url!, input.token), host, { nodeID: input.nodeID ?? `worker-${process.pid}` })
  await engine.register()
  const worked = await engine.executeOne()
  await send({ kind: "finished", worked, pid: process.pid })
  engine.stop()
  process.disconnect()
}
main().catch(async error => {
  await send({ kind: "failed", message: error instanceof Error ? error.message : String(error) }).catch(() => {})
  process.exitCode = 1
  process.disconnect?.()
})
