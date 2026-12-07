import { deepEqual, equal, notEqual, ok } from "node:assert/strict"
import { fork, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { test } from "node:test"
import type { RestartWorkerMessage } from "./fixtures/restart-worker.js"
import { ScenarioHarness } from "./fixtures/scenario-harness.js"

interface WorkerExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

interface Worker {
  readonly child: ChildProcess
  readonly message: Promise<RestartWorkerMessage>
  readonly closed: Promise<WorkerExit>
  stop(): Promise<void>
}

function isWorkerMessage(value: unknown): value is RestartWorkerMessage {
  if (typeof value !== "object" || value === null) return false
  const message = value as Record<string, unknown>
  if (typeof message.pid !== "number") return false
  if (message.kind === "failed") return typeof message.error === "string"
  if (typeof message.runID !== "string") return false
  if (message.kind === "ready") return typeof message.oldToken === "string"
  return message.kind === "completed"
    && typeof message.newToken === "string"
    && typeof message.result === "number"
}

/** 从启动时就监听 IPC 和关闭事件，避免快速进程的消息在等待前丢失。 */
function startWorker(phase: "suspend" | "resume", path: string, signal: AbortSignal): Worker {
  const child = fork(join(__dirname, "fixtures", "restart-worker.ts"), [phase, path], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
    signal,
  })
  let diagnostics = ""
  child.stderr?.on("data", chunk => {
    diagnostics = `${diagnostics}${String(chunk)}`.slice(-16_384)
  })
  let hasMessage = false
  let isClosed = false
  let resolveClosed!: (exit: WorkerExit) => void
  const closed = new Promise<WorkerExit>(done => {
    resolveClosed = done
  })
  const message = new Promise<RestartWorkerMessage>((resolveMessage, rejectMessage) => {
    child.on("message", (value: unknown) => {
      if (!isWorkerMessage(value)) {
        rejectMessage(new Error("工作进程返回了非法 IPC 消息。"))
        return
      }
      hasMessage = true
      if (value.kind === "failed") rejectMessage(new Error(value.error))
      else resolveMessage(value)
    })
    child.once("error", rejectMessage)
    child.once("close", (code, exitSignal) => {
      isClosed = true
      resolveClosed({ code, signal: exitSignal })
      if (!hasMessage) {
        rejectMessage(new Error(`工作进程在发送结果前关闭：code=${code}，signal=${exitSignal}。${diagnostics}`))
      }
    })
  })
  // 清理中被主动终止的进程可能尚未发送消息，仍需消费它的拒绝结果。
  void message.catch(() => {})
  return {
    child,
    message,
    closed,
    async stop() {
      if (!isClosed) child.kill("SIGKILL")
      await closed
    },
  }
}

test("实际终止第一进程后，新进程从磁盘挂起点恢复且不重复第一步骤", { timeout: 20_000 }, async t => {
  const tempRoot = mkdtempSync(join(tmpdir(), "dreamweaver-core-restart-"))
  const workDirectory = join(tempRoot, "restart")
  const statePath = join(workDirectory, "state.json")
  const workers: Worker[] = []

  try {
    mkdirSync(workDirectory)
    const first = startWorker("suspend", statePath, t.signal)
    workers.push(first)
    const ready = await first.message
    equal(ready.kind, "ready")
    if (ready.kind !== "ready") throw new Error("第一进程没有报告挂起完成。")
    equal(ready.pid, first.child.pid)
    notEqual(ready.pid, process.pid)

    const suspended = ScenarioHarness.fromState(readFileSync(statePath, "utf8")).read(ready.runID)
    equal(suspended.snapshot?.state, "suspended")
    equal(suspended.snapshot?.executionToken, null)
    equal(suspended.checkpoint.cursor, 1)
    deepEqual(suspended.checkpoint.completedSteps, ["step1"])
    equal(suspended.checkpoint.values.step1Executions, 1)
    equal(suspended.checkpoint.values.step2Executions, 0)
    equal(readFileSync(`${statePath}.steps.log`, "utf8"), "step1\n")

    // 必须确认第一进程已经关闭，才能启动只读取文件的独立第二进程。
    equal(first.child.kill("SIGKILL"), true)
    const firstExit = await first.closed
    ok(firstExit.signal !== null || firstExit.code !== 0)

    const second = startWorker("resume", statePath, t.signal)
    workers.push(second)
    const completed = await second.message
    equal(completed.kind, "completed")
    if (completed.kind !== "completed") throw new Error("第二进程没有报告完成。")
    equal(completed.pid, second.child.pid)
    notEqual(completed.pid, ready.pid)
    notEqual(completed.pid, process.pid)
    equal(completed.runID, ready.runID)
    notEqual(completed.newToken, ready.oldToken)
    equal(completed.result, 42)
    deepEqual(await second.closed, { code: 0, signal: null })
    // 真实调用日志独立于可恢复检查点，追加序列能发现任何步骤的重复执行。
    equal(readFileSync(`${statePath}.steps.log`, "utf8"), "step1\nstep2\n")

    const final = ScenarioHarness.fromState(readFileSync(statePath, "utf8")).read(ready.runID)
    equal(final.snapshot?.runID, ready.runID)
    equal(final.snapshot?.state, "completed")
    equal(final.snapshot?.outcome, "succeeded")
    equal(final.snapshot?.executionToken, null)
    equal(final.checkpoint.cursor, 2)
    deepEqual(final.checkpoint.completedSteps, ["step1", "step2"])
    equal(final.checkpoint.values.step1Executions, 1)
    equal(final.checkpoint.values.step2Executions, 1)
    equal(final.result, 42)
  } finally {
    // 超时或断言失败也关闭已启动的进程，等待句柄释放后再删除文件。
    await Promise.all(workers.map(worker => worker.stop()))
    const absoluteRoot = resolve(tempRoot)
    const absoluteTarget = resolve(workDirectory)
    const targetWithinRoot = relative(absoluteRoot, absoluteTarget)
    ok(targetWithinRoot !== ""
      && targetWithinRoot !== ".."
      && !targetWithinRoot.startsWith(`..${sep}`)
      && !isAbsolute(targetWithinRoot))
    rmSync(absoluteTarget, { recursive: true, force: true })
    rmdirSync(absoluteRoot)
  }
})
