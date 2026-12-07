import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import type { ConfirmTransition } from "../../../src/confirmation.js"
import {
  ScenarioHarness,
  type ScenarioCheckpoint,
  type ScenarioUpdate,
} from "./scenario-harness.js"

/** IPC 只报告进程身份和执行结果；检查点必须由新进程从磁盘读取。 */
export type RestartWorkerMessage =
  | { readonly kind: "ready"; readonly pid: number; readonly runID: string; readonly oldToken: string }
  | { readonly kind: "completed"; readonly pid: number; readonly runID: string; readonly newToken: string; readonly result: number }
  | { readonly kind: "failed"; readonly pid: number; readonly error: string }

const runID = "run-process-restart"

/** 独立于检查点记录真实步骤调用，每次执行都追加，不能由状态恢复覆盖计数。 */
function runStep(path: string, step: "step1" | "step2", calculate: () => number): number {
  appendFileSync(`${path}.steps.log`, `${step}\n`, "utf8")
  return calculate()
}

/** 同目录临时文件写完再替换单记录，避免半份 JSON 被后续进程读取。 */
function persist(harness: ScenarioHarness, path: string): void {
  const temporaryPath = `${path}.${process.pid}.tmp`
  writeFileSync(temporaryPath, harness.exportState(), "utf8")
  renameSync(temporaryPath, path)
}

/** 外部状态先提交并写盘，之后才向真实 Core 返回 accepted。 */
function confirmPersisted(
  harness: ScenarioHarness,
  path: string,
  update: ScenarioUpdate = {},
): ConfirmTransition {
  return harness.confirm(update, async operation => {
    const decision = operation.commit()
    if (decision === "accepted") persist(harness, path)
    return decision
  })
}

function send(message: RestartWorkerMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    if (process.send === undefined) {
      reject(new Error("重启测试的工作进程必须使用 IPC 启动。"))
      return
    }
    process.send(message, error => {
      if (error !== null) reject(error)
      else resolve()
    })
  })
}

async function suspendAfterFirstStep(path: string): Promise<void> {
  const harness = new ScenarioHarness()
  const core = harness.create(runID)
  const started = await core.start(confirmPersisted(harness, path))
  const before = harness.read(runID).checkpoint
  if (before.cursor !== 0) throw new Error("首次执行必须从第一个步骤开始。")

  const checkpoint: ScenarioCheckpoint = {
    cursor: 1,
    values: { ...before.values, seed: runStep(path, "step1", () => 21), step1Executions: 1, step2Executions: 0 },
    completedSteps: [...before.completedSteps, "step1"],
  }
  await core.suspend(started.executionToken, confirmPersisted(harness, path, { checkpoint }))

  // 保持第一进程存活，父进程收到确认完成消息后执行真正的强制终止。
  const disconnected = new Promise<void>(resolve => process.once("disconnect", resolve))
  await send({ kind: "ready", pid: process.pid, runID, oldToken: started.executionToken })
  await disconnected
}

async function continueFromDisk(path: string): Promise<void> {
  // 此处没有接收第一进程或父进程的内存状态，恢复依据仅为文件内容。
  const harness = ScenarioHarness.fromState(readFileSync(path, "utf8"))
  const saved = harness.read(runID)
  if (saved.snapshot?.state !== "suspended") throw new Error("重启只能从已确认的挂起点继续。")
  const core = harness.restore(runID)
  const resumed = await core.resume(confirmPersisted(harness, path))
  const checkpoint = harness.read(runID).checkpoint
  const seed = checkpoint.values.seed
  if (checkpoint.cursor !== 1 || typeof seed !== "number") {
    throw new Error("磁盘检查点缺少第一步骤的执行结果。")
  }
  if (checkpoint.values.step1Executions !== 1 || checkpoint.values.step2Executions !== 0) {
    throw new Error("检查点中的步骤执行计数不正确。")
  }

  const result = runStep(path, "step2", () => seed * 2)
  const next: ScenarioCheckpoint = {
    cursor: 2,
    values: { ...checkpoint.values, step2Executions: 1 },
    completedSteps: [...checkpoint.completedSteps, "step2"],
  }
  await core.complete(
    { executionToken: resumed.executionToken, outcome: "succeeded" },
    confirmPersisted(harness, path, { checkpoint: next, result }),
  )
  await send({ kind: "completed", pid: process.pid, runID, newToken: resumed.executionToken, result })
  if (process.connected) process.disconnect()
}

async function main(): Promise<void> {
  const phase = process.argv[2]
  const path = process.argv[3]
  if (path === undefined) throw new Error("缺少检查点文件路径。")
  if (phase === "suspend") await suspendAfterFirstStep(path)
  else if (phase === "resume") await continueFromDisk(path)
  else throw new Error("未知的重启测试阶段。")
}

void main().catch(async error => {
  process.exitCode = 1
  try {
    await send({ kind: "failed", pid: process.pid, error: error instanceof Error ? error.stack ?? error.message : String(error) })
  } catch {
    // 父进程已断开时仍保留非零退出码，不再创建重试或后台任务。
  }
  if (process.connected) process.disconnect()
})
