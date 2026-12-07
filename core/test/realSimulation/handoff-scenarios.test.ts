import { deepEqual, equal, notEqual, ok, rejects, throws } from "node:assert/strict"
import { test } from "node:test"
import { CoreError, type CoreErrorCode } from "../../src/errors.js"
import {
  ScenarioHarness,
  type ScenarioCheckpoint,
  type ScenarioMessage,
  type ScenarioOperation,
  type ScenarioUpdate,
} from "./fixtures/scenario-harness.js"

// 这里的事务与消息箱是测试替身，用来验证 Core 与 Harness 的交接协议，
// 不代表真实数据库已经具备相同的事务、持久化或消息投递保证。

/** 用显式门闩推进交接窗口，测试不依赖机器速度或 sleep。 */
function gate(): { promise: Promise<void>; release(): void } {
  let release: () => void = () => { throw new Error("门闩尚未初始化") }
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

/** 捕获真实 Core 的拒绝，保留操作 ID 供后续回执核对。 */
async function expectCoreError(
  pending: Promise<unknown>,
  code: CoreErrorCode,
): Promise<CoreError> {
  let captured: CoreError | undefined
  await rejects(pending, error => {
    ok(error instanceof CoreError)
    equal(error.code, code)
    captured = error
    return true
  })
  ok(captured)
  return captured
}

/**
 * 测试中的 Harness 调用策略：没有确定回执就不解决交接。
 * Core 无法判断外部证据是否真实，不能自行将“查不到”推断为 rejected。
 */
function reconcile(harness: ScenarioHarness, runID: string, operationID: string): boolean {
  const decision = harness.decision(operationID)
  if (decision === "unknown") return false
  harness.core(runID).resolveTransition(operationID, decision)
  return true
}

function checkpoint(cursor: number): ScenarioCheckpoint {
  return { cursor, values: { subtotal: cursor * 10 }, completedSteps: [`step-${cursor}`] }
}

test("提交前明确拒绝不产生半份数据，持有旧操作也不能迟到提交", async () => {
  const harness = new ScenarioHarness()
  const core = harness.create("reject-before-commit")
  const observer = harness.create("reject-observer")
  const started = await core.start(harness.confirm())
  await observer.start(harness.confirm())
  const before = harness.read(started.runID)
  const observerBefore = harness.read("reject-observer")
  const message: ScenarioMessage = {
    messageID: "rejected-message",
    fromRunID: started.runID,
    toRunID: "reject-observer",
    value: 20,
  }
  const update: ScenarioUpdate = {
    checkpoint: checkpoint(1),
    waitingFor: ["worker"],
    messages: [message],
  }
  let operation: ScenarioOperation | undefined

  const error = await expectCoreError(core.suspend(started.executionToken, harness.confirm(
    update,
    async op => {
      operation = op
      return op.reject()
    },
  )), "CONFIRMATION_REJECTED")

  ok(operation)
  equal(error.operationID, operation.proposal.operationID)
  equal(harness.decision(operation.proposal.operationID), "rejected")
  deepEqual(core.getSnapshot(), started)
  deepEqual(harness.read(started.runID), before)
  deepEqual(harness.read("reject-observer"), observerBefore)

  // 拒绝必须终结原写入资格，不能仅因为当前还没写入就声称 rejected。
  equal(operation.commit(), "rejected")
  deepEqual(harness.read(started.runID), before)
  deepEqual(harness.read("reject-observer"), observerBefore)

  const suspended = await core.suspend(started.executionToken, harness.confirm(update))
  deepEqual(harness.read(started.runID).snapshot, suspended)
  deepEqual(harness.read(started.runID).checkpoint, checkpoint(1))
  deepEqual(harness.read(started.runID).waitingFor, ["worker"])
  deepEqual(harness.read("reject-observer").inbox, [message])
})

for (const response of ["throw", "unknown"] as const) {
  test(`挂起已提交但确认响应 ${response}，按回执安装原候选且不重复投递`, async () => {
    const harness = new ScenarioHarness()
    const core = harness.create(`committed-response-${response}`)
    const observer = harness.create(`response-observer-${response}`)
    const started = await core.start(harness.confirm())
    await observer.start(harness.confirm())
    const message: ScenarioMessage = {
      messageID: `committed-message-${response}`,
      fromRunID: started.runID,
      toRunID: `response-observer-${response}`,
      value: 30,
    }
    const cause = new Error("持久化成功后确认响应丢失")
    let operation: ScenarioOperation | undefined

    const error = await expectCoreError(core.suspend(started.executionToken, harness.confirm(
      { checkpoint: checkpoint(2), waitingFor: ["worker"], messages: [message] },
      async op => {
        operation = op
        equal(op.commit(), "accepted")
        if (response === "throw") throw cause
        return "unknown"
      },
    )), "CONFIRMATION_UNKNOWN")

    ok(operation)
    equal(error.operationID, operation.proposal.operationID)
    if (response === "throw") equal(error.cause, cause)
    equal(harness.decision(operation.proposal.operationID), "accepted")
    deepEqual(harness.read(started.runID).snapshot, operation.proposal.after)
    deepEqual(harness.read(started.runID).checkpoint, checkpoint(2))
    deepEqual(harness.read(message.toRunID).inbox, [message])
    deepEqual(core.getSnapshot(), started)

    await expectCoreError(core.requestSuspend(harness.confirm()), "TRANSITION_BUSY")
    await expectCoreError(core.complete({
      executionToken: started.executionToken,
      outcome: "succeeded",
    }, harness.confirm()), "TRANSITION_BUSY")

    const confirmations = harness.confirmationCalls
    equal(reconcile(harness, started.runID, operation.proposal.operationID), true)
    deepEqual(core.getSnapshot(), operation.proposal.after)
    equal(harness.confirmationCalls, confirmations)

    // 回执查询、显式解决以及重复 commit 都不能重新执行消息投递。
    equal(operation.commit(), "accepted")
    deepEqual(harness.read(message.toRunID).inbox, [message])
    const operationID = operation.proposal.operationID
    throws(() => core.resolveTransition(operationID, "accepted"), error => {
      ok(error instanceof CoreError)
      equal(error.code, "INVALID_TRANSITION")
      return true
    })
  })
}

test("pending 操作查不到确定回执时保持 unknown，迟到提交后才能接受原候选", async () => {
  const harness = new ScenarioHarness()
  const core = harness.create("pending-then-commit")
  const started = await core.start(harness.confirm())
  const before = harness.read(started.runID)
  let operation: ScenarioOperation | undefined

  await expectCoreError(core.suspend(started.executionToken, harness.confirm(
    { checkpoint: checkpoint(3), waitingFor: ["worker"] },
    async op => {
      operation = op
      return "unknown"
    },
  )), "CONFIRMATION_UNKNOWN")

  ok(operation)
  equal(harness.decision(operation.proposal.operationID), "unknown")
  deepEqual(harness.read(started.runID), before)
  equal(reconcile(harness, started.runID, operation.proposal.operationID), false)
  deepEqual(core.getSnapshot(), started)
  await expectCoreError(core.resume(harness.confirm()), "TRANSITION_BUSY")

  // 当前无已提交记录不能证明将来不会提交；原操作仍可在此处完成。
  equal(operation.commit(), "accepted")
  equal(harness.decision(operation.proposal.operationID), "accepted")
  equal(reconcile(harness, started.runID, operation.proposal.operationID), true)
  deepEqual(core.getSnapshot(), operation.proposal.after)
  deepEqual(harness.read(started.runID).checkpoint, checkpoint(3))
})

test("unknown 后明确终结原操作才能拒绝解决，迟到 commit 不得改变旧状态", async () => {
  const harness = new ScenarioHarness()
  const core = harness.create("pending-then-reject")
  const started = await core.start(harness.confirm())
  const before = harness.read(started.runID)
  let operation: ScenarioOperation | undefined

  await expectCoreError(core.suspend(started.executionToken, harness.confirm(
    { checkpoint: checkpoint(4) },
    async op => {
      operation = op
      return "unknown"
    },
  )), "CONFIRMATION_UNKNOWN")

  ok(operation)
  equal(reconcile(harness, started.runID, operation.proposal.operationID), false)
  equal(operation.reject(), "rejected")
  equal(harness.decision(operation.proposal.operationID), "rejected")
  equal(operation.commit(), "rejected")
  equal(reconcile(harness, started.runID, operation.proposal.operationID), true)
  deepEqual(core.getSnapshot(), started)
  deepEqual(harness.read(started.runID), before)

  equal(operation.commit(), "rejected")
  const suspended = await core.suspend(started.executionToken, harness.confirm({
    checkpoint: checkpoint(4),
  }))
  deepEqual(harness.read(started.runID).snapshot, suspended)
  deepEqual(harness.read(started.runID).checkpoint, checkpoint(4))
})

for (const arrival of ["before-registration", "before-confirm-response", "after-suspend"] as const) {
  test(`消息在 ${arrival} 到达且重复投递，仍只唤醒并处理一次`, async () => {
    const harness = new ScenarioHarness()
    const core = harness.create(`waiter-${arrival}`)
    const started = await core.start(harness.confirm())
    const message: ScenarioMessage = {
      messageID: `wake-message-${arrival}`,
      fromRunID: "worker-B",
      toRunID: started.runID,
      value: 42,
    }
    const update: ScenarioUpdate = {
      checkpoint: { cursor: 1, values: { subtotal: 8 }, completedSteps: ["prepare"] },
      waitingFor: [message.fromRunID],
    }
    const deliverTwice = () => {
      harness.deliver(message)
      harness.deliver({ ...message })
    }

    if (arrival === "before-registration") {
      const prepared = gate()
      const commit = gate()
      const suspending = core.suspend(started.executionToken, harness.confirm(update, async op => {
        prepared.release()
        await commit.promise
        return op.commit()
      }))
      await prepared.promise
      try {
        // 已准备交接但尚未登记等待；提交时必须保留这段窗口中新到的信箱数据。
        equal(harness.read(started.runID).snapshot.state, "started")
        deepEqual(harness.read(started.runID).waitingFor, [])
        deliverTwice()
        equal(await harness.wake(started.runID), false)
        deepEqual(harness.read(started.runID).inbox, [message])
      } finally {
        commit.release()
      }
      await suspending
    } else if (arrival === "before-confirm-response") {
      const committed = gate()
      const response = gate()
      const suspending = core.suspend(started.executionToken, harness.confirm(update, async op => {
        equal(op.commit(), "accepted")
        committed.release()
        await response.promise
        return "accepted"
      }))
      await committed.promise
      try {
        equal(harness.read(started.runID).snapshot.state, "suspended")
        deepEqual(core.getSnapshot(), started)
        deliverTwice()
        equal(await harness.wake(started.runID), false)
        deepEqual(harness.read(started.runID).inbox, [message])
        deepEqual(harness.read(started.runID).consumedMessageIDs, [])
      } finally {
        response.release()
      }
      await suspending
    } else {
      await core.suspend(started.executionToken, harness.confirm(update))
    }

    if (arrival === "after-suspend") deliverTwice()
    equal(harness.ready(started.runID), true)
    deepEqual(harness.read(started.runID).inbox, [message])

    // 并发发起重复唤醒，也只能恢复一次；默认提交同步，第二次可直接读到恢复态。
    const wakeResults = await Promise.all([
      harness.wake(started.runID),
      harness.wake(started.runID),
    ])
    equal(wakeResults.filter(Boolean).length, 1)
    const resumed = core.getSnapshot()
    ok(resumed !== null && resumed.state === "resumed")
    notEqual(resumed.executionToken, started.executionToken)
    const confirmations = harness.confirmationCalls
    equal(await harness.wake(started.runID), false)
    equal(harness.confirmationCalls, confirmations)

    // 测试任务显式消费消息并保存处理结果；这不把消息机制加入 Core。
    await core.complete({ executionToken: resumed.executionToken, outcome: "succeeded" }, harness.confirm({
      checkpoint: {
        cursor: 2,
        values: { subtotal: 8, received: message.value },
        completedSteps: ["prepare", "consume-worker-B"],
      },
      waitingFor: [],
      consumeMessageIDs: [message.messageID],
      result: 8 + message.value,
    }))

    deliverTwice()
    const completed = harness.read(started.runID)
    equal(completed.snapshot.state, "completed")
    equal(completed.result, 50)
    deepEqual(completed.checkpoint?.completedSteps, ["prepare", "consume-worker-B"])
    deepEqual(completed.consumedMessageIDs, [message.messageID])
    deepEqual(completed.inbox, [])
    equal(await harness.wake(started.runID), false)
  })
}
