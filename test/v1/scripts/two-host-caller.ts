import { hostname } from "node:os"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import { CapacityHost } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { RpcClient, RpcError } from "../src/network.js"
import { sequenceAgent } from "../fixtures/agents.js"
import { canonical } from "../src/json.js"
import type { Json, RunRecord } from "../src/contracts.js"

export interface TwoHostCallerOptions {
  url: string; token: string; requestKey: string; scenario: "normal" | "effect";
  expectedHost?: string; report: string; timeoutMs?: number;
  onEvent?: (event: Record<string, unknown>) => void
}
export function probeRequestInput(scenario: "normal" | "effect", requestKey: string): Json {
  return { actions: [{ key: "remote-probe", kind: "agent", target: { id: "probe.echo", version: "1" }, input: scenario === "effect"
    ? { mode: "effect", payload: { requestKey } } : { greeting: "two-host Harness probe", requestKey } }] }
}
function verify(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value) }

/** The caller has no probe agent or capacity: all probe work must be claimed remotely. */
export async function runTwoHostCaller(options: TwoHostCallerOptions): Promise<Record<string, unknown>> {
  const runtime = new RpcClient(options.url, options.token, { timeoutMs: 1500 })
  const deadline = Date.now() + (options.timeoutMs ?? 120_000)
  const startedAt = new Date().toISOString()
  let reconnectErrors = 0; let observedErrors = 0; let loggedErrors = 0
  let runID: string | null = null; let root: RunRecord | null = null
  const emit = (event: Record<string, unknown>) => options.onEvent?.(event)
  const observe = (error: unknown) => {
    observedErrors++
    if (error instanceof RpcError && error.code === "TRANSPORT_UNCERTAIN") reconnectErrors++
    if (loggedErrors++ < 5) emit({ event: "caller-error", code: error instanceof RpcError ? error.code : "RUNTIME_ERROR", message: error instanceof Error ? error.message : String(error) })
  }
  const engine = new Engine(runtime, new CapacityHost(), { nodeID: `two-host-caller:${hostname()}:${process.pid}`, heartbeatMs: 500, registrationMs: 1000, onError: observe }).registerAgent(sequenceAgent())
  const input = probeRequestInput(options.scenario, options.requestKey)
  let report: Record<string, unknown>
  try {
    while (Date.now() < deadline) {
      try {
        if (!runID) {
          root = await runtime.createRun({ id: "demo", version: "1" }, input, options.requestKey)
          runID = root.id
          emit({ event: "submitted", runID, requestKey: options.requestKey, scenario: options.scenario })
        }
        await engine.tick()
        root = await runtime.getRun(runID)
        if (root.result) break
        if (root.recoveryReason) {
          // This driver only prepares idempotently keyed Action requests. Querying its
          // persisted continuation makes a transport-only retry safe; no external
          // Action resolution or uncertain remote effect is approved here.
          if (root.recoveryReason.includes("Coordinator response unavailable") || root.recoveryReason === "TRANSPORT_UNCERTAIN") {
            await runtime.retryRun(root.id, root.revision, "Controller reconnected, inspected durable continuation and Action identities; retrying deterministic sequence driver only")
          } else throw new Error(`Caller run paused: ${root.recoveryReason}`)
        }
      } catch (error) {
        observe(error)
        if (!(error instanceof RpcError) || !["TRANSPORT_UNCERTAIN", "STALE_LEASE", "REGISTRATION_EXPIRED"].includes(error.code)) throw error
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    verify(root?.result, "Timed out waiting for remote probe completion")
    verify(root.result.kind === "succeeded", `Caller ended ${root.result.kind}: ${root.result.reason ?? ""}`)
    const actions = await runtime.listActions(root.id)
    verify(actions.length === 1, "Caller must have exactly one logical remote Action")
    const outer = actions[0]!
    verify(outer.request.kind === "agent" && outer.remoteRunID, "Missing remote Run identity")
    verify(outer.outcome?.kind === "succeeded", "Remote Action did not succeed")
    const remoteRun = await runtime.getRun(outer.remoteRunID)
    verify(remoteRun.parentActionID === outer.id, "Remote Run does not belong to this Action")
    verify(canonical(remoteRun.result) === canonical(outer.outcome), "Remote Run result differs from the delivered Action result")
    const metadata = remoteRun.result?.value
    verify(object(metadata), "Remote probe did not return host metadata")
    verify(typeof metadata.hostname === "string" && metadata.hostname !== hostname(), "Probe executed on the local hostname")
    verify(!options.expectedHost || metadata.hostname === options.expectedHost, "Remote hostname did not match --expected-host")
    verify(typeof metadata.platform === "string" && (process.platform !== "win32" || metadata.platform === "linux"), "Windows caller expected a Linux remote worker")
    verify(Number.isSafeInteger(metadata.pid) && Number(metadata.pid) > 0, "Remote process ID missing")
    verify(metadata.runID === remoteRun.id, "Remote metadata identifies another Run")
    verify(canonical(metadata.input) === canonical(outer.request.input), "Remote input changed during invocation")
    const remoteActions = await runtime.listActions(remoteRun.id)
    if (options.scenario === "effect") {
      verify(remoteActions.length === 1 && remoteActions[0]!.request.target.id === "probe.effect", "Expected exactly one remote effect Action")
      verify(object(metadata.effect) && metadata.effect.actionID === remoteActions[0]!.id, "Independent effect receipt does not identify its Action")
    } else verify(remoteActions.length === 0, "Normal echo unexpectedly invoked a capacity")
    const replay = await runtime.createRun({ id: "demo", version: "1" }, input, options.requestKey)
    verify(replay.id === root.id, "Stable request key created another Run")
    verify((await runtime.listActions(root.id)).length === 1, "Replay created another remote Action")
    report = {
      passed: true, scenario: options.scenario, requestKey: options.requestKey, startedAt, completedAt: new Date().toISOString(),
      local: { hostname: hostname(), platform: process.platform, pid: process.pid },
      remote: metadata, rootRunID: root.id, remoteRunID: remoteRun.id, outerActionID: outer.id,
      epochs: { caller: root.epoch, remote: remoteRun.epoch, outerAction: outer.epoch },
      remoteActions: remoteActions.map(action => ({ id: action.id, epoch: action.epoch, attempt: action.attempt, status: action.status, outcome: action.outcome })),
      remoteReceipt: metadata.effect ?? null, reconnectErrors, observedErrors, replayRunID: replay.id,
      checks: { differentHost: true, expectedHost: !options.expectedHost || metadata.hostname === options.expectedHost, stableRequest: true, oneOuterAction: true, remoteResultMatches: true },
    }
    emit({ event: "validated", runID: root.id, remoteRunID: remoteRun.id, remoteHostname: metadata.hostname, reconnectErrors })
  } catch (error) {
    report = { passed: false, scenario: options.scenario, requestKey: options.requestKey, startedAt, completedAt: new Date().toISOString(), rootRunID: runID,
      local: { hostname: hostname(), platform: process.platform, pid: process.pid }, reconnectErrors, observedErrors,
      error: error instanceof Error ? error.message : String(error) }
    emit({ event: "validation-failed", runID, error: report.error })
  } finally { engine.stop() }
  await mkdir(path.dirname(path.resolve(options.report)), { recursive: true })
  await writeFile(options.report, `${JSON.stringify(report, null, 2)}\n`)
  return report
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    url: { type: "string", default: "http://127.0.0.1:4317" }, "request-key": { type: "string" }, scenario: { type: "string", default: "normal" },
    "expected-host": { type: "string" }, report: { type: "string" }, "timeout-ms": { type: "string", default: "120000" },
  } })
  const token = process.env.HARNESS_TOKEN
  if (!token || !values["request-key"] || !values.report) throw new Error("Supply --request-key, --report and HARNESS_TOKEN")
  if (!["normal", "effect"].includes(values.scenario!)) throw new Error("scenario must be normal or effect")
  const timeoutMs = Number(values["timeout-ms"])
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("Invalid timeout-ms")
  const report = await runTwoHostCaller({ url: values.url!, token, requestKey: values["request-key"], scenario: values.scenario as "normal" | "effect", expectedHost: values["expected-host"], report: values.report, timeoutMs,
    onEvent: event => console.log(JSON.stringify(event)) })
  if (!report.passed) process.exitCode = 1
}
if (require.main === module) main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
