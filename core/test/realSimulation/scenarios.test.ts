import { deepEqual, equal, notEqual, ok, rejects } from "node:assert/strict"
import { test } from "node:test"
import { CoreError } from "../../src/errors.js"
import {
  ScenarioHarness,
  type ScenarioCheckpoint,
} from "./fixtures/scenario-harness.js"

test("分步审批：保存进度后挂起，审批消息到达才恢复并执行下一步", async () => {
  const harness = new ScenarioHarness()
  const core = harness.create("approval")
  const started = await core.start(harness.confirm())
  const executions = { draft: 0, publish: 0 }

  // 同一脚本可以再次调用；是否执行下一步取决于保存的进度和状态。
  async function advanceApproval(current: ScenarioHarness): Promise<void> {
    const record = current.read("approval")
    if (record.snapshot.state !== "started" && record.snapshot.state !== "resumed") return
    const activeCore = current.core("approval")

    if (record.checkpoint.cursor === 0) {
      executions.draft += 1
      await activeCore.requestSuspend(current.confirm({
        checkpoint: {
          cursor: 1,
          values: { draft: "待审批内容" },
          completedSteps: ["draft"],
        },
      }))
      await activeCore.suspend(record.snapshot.executionToken, current.confirm({ waitingFor: ["reviewer"] }))
      return
    }

    if (record.checkpoint.cursor === 1) {
      const approval = record.inbox.find(message => message.fromRunID === "reviewer")
      if (approval === undefined) return
      equal(approval.value, 1)
      executions.publish += 1
      await activeCore.complete({
        executionToken: record.snapshot.executionToken,
        outcome: "succeeded",
      }, current.confirm({
        checkpoint: {
          cursor: 2,
          values: { draft: "待审批内容", approved: true },
          completedSteps: ["draft", "publish"],
        },
        waitingFor: [],
        consumeMessageIDs: [approval.messageID],
        result: 1,
      }))
    }
  }

  await advanceApproval(harness)
  equal(harness.read("approval").snapshot.state, "suspended")
  equal(harness.ready("approval"), false)
  equal(await harness.wake("approval"), false)
  await advanceApproval(harness)
  deepEqual(executions, { draft: 1, publish: 0 })

  const approval = { messageID: "approval-1", fromRunID: "reviewer", toRunID: "approval", value: 1 }
  harness.deliver(approval)
  harness.deliver(approval)
  equal(harness.read("approval").inbox.length, 1)
  equal(harness.ready("approval"), true)
  equal(await harness.wake("approval"), true)
  notEqual(harness.read("approval").snapshot.executionToken, started.executionToken)
  equal(harness.read("approval").checkpoint.values.draft, "待审批内容")
  equal(harness.read("approval").inbox.length, 1)

  await advanceApproval(harness)
  await advanceApproval(harness)
  const completed = harness.read("approval")
  equal(completed.snapshot.state, "completed")
  equal(completed.snapshot.outcome, "succeeded")
  equal(completed.result, 1)
  deepEqual(completed.checkpoint.completedSteps, ["draft", "publish"])
  deepEqual(completed.consumedMessageIDs, ["approval-1"])
  deepEqual(executions, { draft: 1, publish: 1 })

  // 已消费的消息重投不会再次入箱，也不会唤醒已完成的执行。
  harness.deliver(approval)
  equal(harness.read("approval").inbox.length, 0)
  equal(await harness.wake("approval"), false)
})

test("共享 Harness：P 派生 A/B，序列化重建后 A 取回上下文得到 8，P 汇总为 15", async () => {
  const harness = new ScenarioHarness()
  const parent = harness.create("P")
  const parentStarted = await parent.start(harness.confirm())
  const executions = { parentPrepare: 0, aPrepare: 0, aFinish: 0, b: 0, parentFinish: 0 }

  async function advanceParent(current: ScenarioHarness): Promise<void> {
    const record = current.read("P")
    if (record.snapshot.state !== "started" && record.snapshot.state !== "resumed") return
    const parentCore = current.core("P")

    if (record.checkpoint.cursor === 0) {
      executions.parentPrepare += 1
      await current.create("A").start(current.confirm())
      await current.create("B").start(current.confirm())
      await parentCore.requestSuspend(current.confirm({
        checkpoint: {
          cursor: 1,
          values: { childA: "A", childB: "B" },
          completedSteps: ["spawn-children"],
        },
      }))
      await parentCore.suspend(record.snapshot.executionToken, current.confirm({ waitingFor: ["A", "B"] }))
      return
    }

    if (record.checkpoint.cursor === 1) {
      const a = record.inbox.find(message => message.fromRunID === record.checkpoint.values.childA)
      const b = record.inbox.find(message => message.fromRunID === record.checkpoint.values.childB)
      if (a === undefined || b === undefined) return
      executions.parentFinish += 1
      await parentCore.complete({
        executionToken: record.snapshot.executionToken,
        outcome: "succeeded",
      }, current.confirm({
        checkpoint: {
          cursor: 2,
          values: { childA: "A", childB: "B", total: a.value + b.value },
          completedSteps: ["spawn-children", "join-children"],
        },
        waitingFor: [],
        consumeMessageIDs: [a.messageID, b.messageID],
        result: a.value + b.value,
      }))
    }
  }

  async function advanceA(current: ScenarioHarness): Promise<void> {
    const record = current.read("A")
    if (record.snapshot.state !== "started" && record.snapshot.state !== "resumed") return
    const aCore = current.core("A")

    if (record.checkpoint.cursor === 0) {
      executions.aPrepare += 1
      await aCore.requestSuspend(current.confirm({
        checkpoint: { cursor: 1, values: { base: 1 }, completedSteps: ["prepare-base"] },
      }))
      await aCore.suspend(record.snapshot.executionToken, current.confirm({ waitingFor: ["B"] }))
      return
    }

    if (record.checkpoint.cursor === 1) {
      const b = record.inbox.find(message => message.fromRunID === "B")
      if (b === undefined) return
      const base = record.checkpoint.values.base
      equal(base, 1)
      ok(typeof base === "number")
      executions.aFinish += 1
      const result = base + b.value
      await aCore.complete({
        executionToken: record.snapshot.executionToken,
        outcome: "succeeded",
      }, current.confirm({
        checkpoint: {
          cursor: 2,
          values: { base, fromB: b.value, sum: result },
          completedSteps: ["prepare-base", "join-B"],
        },
        waitingFor: [],
        consumeMessageIDs: [b.messageID],
        result,
        messages: [{ messageID: "A-to-P", fromRunID: "A", toRunID: "P", value: result }],
      }))
    }
  }

  async function advanceB(current: ScenarioHarness): Promise<void> {
    const record = current.read("B")
    if (record.snapshot.state !== "started" && record.snapshot.state !== "resumed") return
    executions.b += 1
    await current.core("B").complete({
      executionToken: record.snapshot.executionToken,
      outcome: "succeeded",
    }, current.confirm({
      checkpoint: { cursor: 1, values: { value: 7 }, completedSteps: ["compute-seven"] },
      result: 7,
      messages: [
        { messageID: "B-to-A", fromRunID: "B", toRunID: "A", value: 7 },
        { messageID: "B-to-P", fromRunID: "B", toRunID: "P", value: 7 },
      ],
    }))
  }

  await advanceParent(harness)
  const aStarted = harness.core("A").getSnapshot()
  ok(aStarted && aStarted.state === "started")
  await advanceA(harness)
  equal(harness.read("P").snapshot.state, "suspended")
  equal(harness.read("A").snapshot.state, "suspended")
  equal(await harness.wake("A"), false)
  equal(await harness.wake("P"), false)
  await advanceB(harness)
  equal(harness.read("A").inbox.length, 1)
  equal(harness.read("P").inbox.length, 1)
  equal(harness.ready("A"), true)
  equal(harness.ready("P"), false)

  // 新 Harness 从字符串恢复，三个句柄全部重建，业务上下文不能靠旧对象引用保留。
  const restored = ScenarioHarness.fromState(harness.exportState())
  restored.restore("P")
  restored.restore("A")
  restored.restore("B")
  equal(await restored.wake("P"), false)
  equal(await restored.wake("A"), true)
  const aResumed = restored.core("A").getSnapshot()
  ok(aResumed && aResumed.state === "resumed")
  notEqual(aResumed.executionToken, aStarted.executionToken)
  deepEqual(restored.read("A").checkpoint, {
    cursor: 1,
    values: { base: 1 },
    completedSteps: ["prepare-base"],
  })

  const confirmations = restored.confirmationCalls
  await rejects(restored.core("A").complete({
    executionToken: aStarted.executionToken,
    outcome: "succeeded",
  }, restored.confirm()), error => {
    ok(error instanceof CoreError)
    equal(error.code, "INVALID_EXECUTION_TOKEN")
    return true
  })
  equal(restored.confirmationCalls, confirmations)
  equal(restored.read("A").inbox.length, 1)

  await advanceA(restored)
  equal(restored.read("A").result, 8)
  equal(restored.ready("P"), true)
  equal(await restored.wake("P"), true)
  notEqual(restored.read("P").snapshot.executionToken, parentStarted.executionToken)
  await advanceParent(restored)

  equal(restored.read("P").result, 15)
  equal(restored.read("P").checkpoint.values.total, 15)
  for (const runID of ["P", "A", "B"]) {
    equal(restored.read(runID).snapshot.state, "completed")
    equal(restored.read(runID).snapshot.executionToken, null)
    equal(await restored.wake(runID), false)
  }
  deepEqual([...restored.read("A").consumedMessageIDs].sort(), ["B-to-A"])
  deepEqual([...restored.read("P").consumedMessageIDs].sort(), ["A-to-P", "B-to-P"])

  restored.deliver({ messageID: "B-to-A", fromRunID: "B", toRunID: "A", value: 7 })
  equal(restored.read("A").inbox.length, 0)
  await advanceA(restored)
  await advanceB(restored)
  await advanceParent(restored)
  deepEqual(executions, { parentPrepare: 1, aPrepare: 1, aFinish: 1, b: 1, parentFinish: 1 })
})

test("取消后不合作工具仍可返回，但旧执行资格不能覆盖取消结果", async () => {
  const harness = new ScenarioHarness()
  const core = harness.create("cancelled-tool")
  const started = await core.start(harness.confirm())
  let releaseTool!: () => void
  const toolGate = new Promise<void>(resolve => { releaseTool = resolve })
  let toolExecutions = 0
  let lateSubmissions = 0

  async function tool(): Promise<number> {
    toolExecutions += 1
    await toolGate
    return 99
  }

  const lateCompletion = tool().then(async result => {
    lateSubmissions += 1
    return core.complete({
      executionToken: started.executionToken,
      outcome: "succeeded",
    }, harness.confirm({ result }))
  })
  equal(toolExecutions, 1)
  const cancelled = await core.complete({
    executionToken: started.executionToken,
    outcome: "cancelled",
  }, harness.confirm({
    checkpoint: { cursor: 1, values: { cancelled: true }, completedSteps: ["cancel"] },
  }))
  const confirmations = harness.confirmationCalls

  // 先安装拒绝断言再释放屏障，避免迟到 Promise 产生未处理拒绝。
  const rejectedLateCompletion = rejects(lateCompletion, error => {
    ok(error instanceof CoreError)
    equal(error.code, "INVALID_TRANSITION")
    return true
  })
  releaseTool()
  await rejectedLateCompletion
  equal(toolExecutions, 1)
  equal(lateSubmissions, 1)
  equal(harness.confirmationCalls, confirmations)
  deepEqual(core.getSnapshot(), cancelled)
  equal(harness.read("cancelled-tool").snapshot.outcome, "cancelled")
  equal(harness.read("cancelled-tool").result, null)

  // 外部消息与生命周期提交不同；消息到达也不能让完成态重新开始。
  harness.deliver({ messageID: "late-tool-result", fromRunID: "tool", toRunID: "cancelled-tool", value: 99 })
  equal(harness.ready("cancelled-tool"), false)
  equal(await harness.wake("cancelled-tool"), false)
  deepEqual(core.getSnapshot(), cancelled)
  equal(harness.read("cancelled-tool").result, null)
})

test("工具失败以 failed 结束，错误详情保留在 Harness 且重建不会重跑工具", async () => {
  const harness = new ScenarioHarness()
  const core = harness.create("failed-tool")
  await core.start(harness.confirm())
  let toolExecutions = 0

  async function advanceTool(current: ScenarioHarness): Promise<void> {
    const record = current.read("failed-tool")
    if (record.snapshot.state !== "started" && record.snapshot.state !== "resumed") return
    let detail: string
    try {
      toolExecutions += 1
      throw new Error("测试工具读取失败：resource missing")
    } catch (error) {
      ok(error instanceof Error)
      detail = error.message
    }
    const checkpoint: ScenarioCheckpoint = {
      cursor: 1,
      values: { stage: "tool-failed" },
      completedSteps: ["tool-attempt"],
    }
    await current.core("failed-tool").complete({
      executionToken: record.snapshot.executionToken,
      outcome: "failed",
    }, current.confirm({ checkpoint, error: detail, result: null }))
  }

  await advanceTool(harness)
  const failed = harness.read("failed-tool")
  equal(failed.snapshot.state, "completed")
  equal(failed.snapshot.outcome, "failed")
  equal(failed.error, "测试工具读取失败：resource missing")
  equal(failed.result, null)
  equal(toolExecutions, 1)
  deepEqual(Object.keys(failed.snapshot).sort(), [
    "executionToken", "outcome", "runID", "state", "suspendRequested",
  ])

  const restored = ScenarioHarness.fromState(harness.exportState())
  restored.restore("failed-tool")
  await advanceTool(restored)
  equal(await restored.wake("failed-tool"), false)
  equal(restored.read("failed-tool").error, "测试工具读取失败：resource missing")
  deepEqual(restored.read("failed-tool").checkpoint.completedSteps, ["tool-attempt"])
  equal(toolExecutions, 1)
})
