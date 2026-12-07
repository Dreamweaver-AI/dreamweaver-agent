import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Coordinator } from "../src/coordinator.js"
import { Engine } from "../src/engine.js"
import { CapacityHost } from "../src/capacity-host.js"
import { RpcClient, startCoordinatorServer } from "../src/network.js"
import { runTwoHostCaller } from "../scripts/two-host-caller.js"

test("caller validates reports and stable replay against an explicitly synthetic remote-host fixture", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "harness-v1-caller-controller-"))
  const coordinator = new Coordinator(path.join(directory, "coordinator.sqlite"))
  const server = await startCoordinatorServer(coordinator, { token: "caller-fixture" })
  const remote = new Engine(new RpcClient(server.url, "caller-fixture"), new CapacityHost(), { nodeID: "fixture-remote" }).registerAgent({
    ref: { id: "probe.echo", version: "1" },
    advance: run => ({ kind: "complete", outcome: { kind: "succeeded", value: {
      hostname: "synthetic.remote.invalid", platform: "linux", pid: 4242, runID: run.id, input: run.input,
    } } }),
  })
  let stopped = false
  await remote.register()
  const remoteLoop = (async () => { while (!stopped) { await remote.tick(); await new Promise(resolve => setTimeout(resolve, 5)) } })()
  const events: Record<string, unknown>[] = []
  const options = { url: server.url, token: "caller-fixture", requestKey: "controller-replay", scenario: "normal" as const, expectedHost: "synthetic.remote.invalid", report: path.join(directory, "report.json"), timeoutMs: 5000, onEvent: (event: Record<string, unknown>) => { events.push(event) } }
  try {
    const first = await runTwoHostCaller(options)
    assert.equal(first.passed, true)
    assert.ok(events.some(event => event.event === "submitted"))
    const second = await runTwoHostCaller(options)
    assert.equal(second.passed, true)
    assert.equal(second.rootRunID, first.rootRunID)
    assert.equal(second.remoteRunID, first.remoteRunID)
    assert.equal(second.outerActionID, first.outerActionID)
    const saved = JSON.parse(await readFile(options.report, "utf8")) as { passed: boolean }
    assert.equal(saved.passed, true)
    const rejected = await runTwoHostCaller({ ...options, expectedHost: "another.remote.invalid" })
    assert.equal(rejected.passed, false)
    assert.match(String(rejected.error), /Remote hostname did not match/)
  } finally {
    stopped = true; remote.stop(); await remoteLoop
    await server.close(); coordinator.close(); await rm(directory, { recursive: true, force: true })
  }
})
