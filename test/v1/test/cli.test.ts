import test from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { RpcClient } from "../src/network.js"

type Event = { event: string; [key: string]: unknown }
function launch(script: string, args: string[], token: string) {
  const child = spawn(process.execPath, ["--import", "tsx", `package/test/v1/scripts/${script}.ts`, ...args], {
    cwd: path.resolve(__dirname, "../../../.."), env: { ...process.env, HARNESS_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  })
  const events: Event[] = []; const emitter = new EventEmitter()
  let pending = ""; let errors = ""
  child.stderr!.on("data", chunk => { errors += String(chunk) })
  child.stdout!.on("data", chunk => {
    pending += String(chunk)
    let newline: number
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline); pending = pending.slice(newline + 1)
      try { const event = JSON.parse(line) as Event; events.push(event); emitter.emit("event", event) } catch { /* Ignore non-protocol diagnostic lines. */ }
    }
  })
  const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve) })
  // The rejection remains observed even when startup fails before a waiter is attached.
  void exited.catch(() => undefined)
  return {
    child, exited,
    waitFor(name: string, timeoutMs = 15_000): Promise<Event> {
      const existing = events.find(event => event.event === name)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); emitter.off("event", onEvent); child.off("exit", onExit); child.off("error", onError) }
        const onEvent = (event: Event) => { if (event.event === name) { cleanup(); resolve(event) } }
        const onExit = (code: number | null) => { cleanup(); reject(new Error(`${script} exited ${code} before ${name}: ${errors}`)) }
        const onError = (error: Error) => { cleanup(); reject(error) }
        const timer = setTimeout(() => { cleanup(); reject(new Error(`${script} did not emit ${name}: ${errors}`)) }, timeoutMs)
        emitter.on("event", onEvent); child.once("exit", onExit); child.once("error", onError)
      })
    },
  }
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolve, reject) => {
    const forced = setTimeout(() => child.kill("SIGKILL"), 3000)
    const deadline = setTimeout(() => { cleanup(); reject(new Error(`Child ${child.pid} failed to stop`)) }, 6000)
    const cleanup = () => { clearTimeout(forced); clearTimeout(deadline); child.off("exit", onExit) }
    const onExit = () => { cleanup(); resolve() }
    child.once("exit", onExit); child.kill("SIGTERM")
  })
}

test("delivered CLI runs coordinator and two independent TCP worker processes", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-cli-"))
  const token = "fixture-cli-communication-domain"
  const children: ChildProcess[] = []
  try {
    const coordinator = launch("coordinator", ["--port", "0", "--db", path.join(directory, "coordinator.sqlite")], token)
    children.push(coordinator.child)
    const ready = await coordinator.waitFor("coordinator-ready")
    const url = String(ready.url)
    const receiver = launch("worker", ["--node", "cli-receiver", "--role", "echo", "--url", url, "--poll-ms", "10"], token)
    children.push(receiver.child)
    await receiver.waitFor("worker-ready")
    const caller = launch("worker", ["--node", "cli-caller", "--role", "caller", "--url", url, "--poll-ms", "10", "--submit", "--request-key", "cli-stable-request", "--exit-on-result"], token)
    children.push(caller.child)
    const submitted = await caller.waitFor("submitted")
    const result = await caller.waitFor("result")
    assert.equal(await caller.exited, 0)
    assert.equal(new Set(children.map(child => child.pid)).size, 3)
    const api = new RpcClient(url, token)
    const parent = await api.getRun(String(submitted.runID))
    assert.equal(parent.result?.kind, "succeeded")
    assert.equal(result.runID, parent.id)
    const actions = await api.listActions(parent.id)
    assert.equal(actions.length, 1)
    assert.equal(actions[0]!.request.kind, "agent")
    assert.ok(actions[0]!.remoteRunID)
    const child = await api.getRun(actions[0]!.remoteRunID!)
    assert.equal(child.parentActionID, actions[0]!.id)
    assert.deepEqual(child.result, { kind: "succeeded", value: { greeting: "Hello from another Agent", sender: "cli-caller" } })
    assert.equal((await api.listActions(parent.id)).length, 1)
  } finally {
    await Promise.all(children.reverse().map(stop))
    await rm(directory, { recursive: true, force: true })
  }
})
