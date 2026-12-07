import { deepEqual, equal, notEqual, notStrictEqual, ok, rejects, throws } from "node:assert/strict"
import { test } from "node:test"
import type { ConfirmTransition, CoreAction, TransitionProposal } from "../src/confirmation.js"
import { CoreError, type CoreErrorCode } from "../src/errors.js"
import { createRunCore, restoreRunCore } from "../src/run-core.js"
import type { CompletionKind, ExecutionToken } from "../src/types.js"

const accept: ConfirmTransition = async () => "accepted"

function assertCoreError(error: unknown, code?: CoreErrorCode): asserts error is CoreError {
  ok(error instanceof CoreError)
  if (code !== undefined) equal(error.code, code)
}

async function expectFailure(operation: () => unknown, code?: CoreErrorCode): Promise<void> {
  await rejects(async () => { await operation() }, error => {
    assertCoreError(error, code)
    return true
  })
}

test("新句柄没有快照，开始后沿用原始 RunID 并取得执行资格", async () => {
  const core = createRunCore("  原始 Run 身份  ")
  equal(core.getSnapshot(), null)

  const started = await core.start(accept)
  equal(typeof started.executionToken, "string")
  ok(started.executionToken.trim().length > 0)
  deepEqual(started, {
    runID: "  原始 Run 身份  ",
    state: "started",
    executionToken: started.executionToken,
    suspendRequested: false,
    outcome: null,
  })
  deepEqual(core.getSnapshot(), started)
})

test("RunID 必须是非空非纯空白字符串", () => {
  for (const value of [undefined, null, 1, {}, [], "", " \t\r\n "]) {
    // 通过断言模拟未遵守 TypeScript 声明的 JavaScript 调用方。
    throws(() => createRunCore(value as string), error => {
      assertCoreError(error, "INVALID_ARGUMENT")
      return true
    })
  }
})

test("开始、请求挂起、挂起、恢复和完成构成完整四态生命周期", async () => {
  const core = createRunCore("run-lifecycle")
  const actions: CoreAction[] = []
  const confirm: ConfirmTransition = async proposal => {
    actions.push(proposal.action)
    return "accepted"
  }

  const started = await core.start(confirm)
  const requested = await core.requestSuspend(confirm)
  equal(requested.state, "started")
  equal(requested.executionToken, started.executionToken)
  equal(requested.suspendRequested, true)

  const suspended = await core.suspend(started.executionToken, confirm)
  deepEqual(suspended, {
    runID: "run-lifecycle",
    state: "suspended",
    executionToken: null,
    suspendRequested: false,
    outcome: null,
  })

  const resumed = await core.resume(confirm)
  equal(resumed.state, "resumed")
  equal(resumed.runID, started.runID)
  notEqual(resumed.executionToken, started.executionToken)
  equal(resumed.suspendRequested, false)
  equal(resumed.outcome, null)

  const completed = await core.complete({
    executionToken: resumed.executionToken,
    outcome: "succeeded",
  }, confirm)
  deepEqual(completed, {
    runID: "run-lifecycle",
    state: "completed",
    executionToken: null,
    suspendRequested: false,
    outcome: "succeeded",
  })
  deepEqual(core.getSnapshot(), completed)
  deepEqual(actions, ["start", "requestSuspend", "suspend", "resume", "complete"])
})

test("未开始时非法动作不会确认或污染句柄，之后仍可以开始", async () => {
  const core = createRunCore("run-not-started")
  let confirmations = 0
  const confirm: ConfirmTransition = async () => {
    confirmations += 1
    return "accepted"
  }
  const unusedToken = "unused-token" as ExecutionToken

  await expectFailure(() => core.requestSuspend(confirm), "INVALID_TRANSITION")
  await expectFailure(() => core.suspend(unusedToken, confirm), "INVALID_TRANSITION")
  await expectFailure(() => core.resume(confirm), "INVALID_TRANSITION")
  await expectFailure(() => core.complete({ executionToken: null, outcome: "cancelled" }, confirm), "INVALID_TRANSITION")
  equal(confirmations, 0)
  equal(core.getSnapshot(), null)

  equal((await core.start(confirm)).state, "started")
  equal(confirmations, 1)
})

test("活动态不能再次开始或直接恢复，校验失败后仍可正常完成", async () => {
  const core = createRunCore("run-active")
  const started = await core.start(accept)
  let confirmations = 0
  const confirm: ConfirmTransition = async () => {
    confirmations += 1
    return "accepted"
  }

  await expectFailure(() => core.start(confirm), "INVALID_TRANSITION")
  await expectFailure(() => core.resume(confirm), "INVALID_TRANSITION")
  equal(confirmations, 0)
  deepEqual(core.getSnapshot(), started)

  await core.complete({ executionToken: started.executionToken, outcome: "succeeded" }, confirm)
  equal(confirmations, 1)
})

test("重复请求挂起保持幂等，不再次调用确认函数", async () => {
  const core = createRunCore("run-repeat-suspend")
  await core.start(accept)
  const requested = await core.requestSuspend(accept)
  let confirmations = 0

  const repeated = await core.requestSuspend(async () => {
    confirmations += 1
    return "accepted"
  })

  equal(confirmations, 0)
  deepEqual(repeated, requested)
  notStrictEqual(repeated, requested)
  deepEqual(core.getSnapshot(), requested)
})

test("恢复轮换令牌，旧令牌和其他 Run 的令牌不能提交", async () => {
  const core = createRunCore("run-token-owner")
  const other = createRunCore("run-token-other")
  const started = await core.start(accept)
  const otherStarted = await other.start(accept)
  await core.requestSuspend(accept)
  await core.suspend(started.executionToken, accept)
  const resumed = await core.resume(accept)
  let confirmations = 0
  const confirm: ConfirmTransition = async () => {
    confirmations += 1
    return "accepted"
  }

  notEqual(resumed.executionToken, started.executionToken)
  notEqual(resumed.executionToken, otherStarted.executionToken)
  for (const token of [started.executionToken, otherStarted.executionToken]) {
    await expectFailure(() => core.suspend(token, confirm), "INVALID_EXECUTION_TOKEN")
    await expectFailure(() => core.complete({ executionToken: token, outcome: "succeeded" }, confirm), "INVALID_EXECUTION_TOKEN")
  }
  await expectFailure(() => core.complete({ executionToken: null, outcome: "cancelled" }, confirm), "INVALID_EXECUTION_TOKEN")
  equal(confirmations, 0)
  deepEqual(core.getSnapshot(), resumed)

  await core.complete({ executionToken: resumed.executionToken, outcome: "succeeded" }, confirm)
  equal(confirmations, 1)
})

for (const outcome of ["succeeded", "failed", "cancelled"] as const) {
  test(`活动执行可以以 ${outcome} 完成，完成后不可再迁移`, async () => {
    const core = createRunCore(`run-outcome-${outcome}`)
    const started = await core.start(accept)
    const completed = await core.complete({ executionToken: started.executionToken, outcome }, accept)
    equal(completed.state, "completed")
    equal(completed.outcome, outcome)
    equal(completed.executionToken, null)
    equal(completed.suspendRequested, false)

    let confirmations = 0
    const confirm: ConfirmTransition = async () => {
      confirmations += 1
      return "accepted"
    }
    await expectFailure(() => core.start(confirm), "INVALID_TRANSITION")
    await expectFailure(() => core.requestSuspend(confirm), "INVALID_TRANSITION")
    await expectFailure(() => core.suspend(started.executionToken, confirm), "INVALID_TRANSITION")
    await expectFailure(() => core.resume(confirm), "INVALID_TRANSITION")
    await expectFailure(() => core.complete({ executionToken: null, outcome: "cancelled" }, confirm), "INVALID_TRANSITION")
    equal(confirmations, 0)
    deepEqual(core.getSnapshot(), completed)
  })
}

test("挂起态只允许使用空令牌取消，其他失败不会阻塞后续取消", async () => {
  const core = restoreRunCore({
    runID: "run-suspended-cancel",
    state: "suspended",
    executionToken: null,
    suspendRequested: false,
    outcome: null,
  })
  const suspended = core.getSnapshot()
  let confirmations = 0
  const confirm: ConfirmTransition = async () => {
    confirmations += 1
    return "accepted"
  }

  await expectFailure(() => core.start(confirm), "INVALID_TRANSITION")
  await expectFailure(() => core.requestSuspend(confirm), "INVALID_TRANSITION")
  await expectFailure(() => core.suspend("old-token" as ExecutionToken, confirm), "INVALID_TRANSITION")
  for (const outcome of ["succeeded", "failed"] as const) {
    await expectFailure(() => core.complete({ executionToken: null, outcome }, confirm))
  }
  await expectFailure(() => core.complete({ executionToken: "old-token" as ExecutionToken, outcome: "cancelled" }, confirm))
  equal(confirmations, 0)
  deepEqual(core.getSnapshot(), suspended)

  const completed = await core.complete({ executionToken: null, outcome: "cancelled" }, confirm)
  equal(completed.outcome, "cancelled")
  equal(confirmations, 1)
})

test("非法完成类别不会调用确认，修正参数后可以重试", async () => {
  const core = createRunCore("run-invalid-outcome")
  const started = await core.start(accept)
  let confirmations = 0
  const confirm: ConfirmTransition = async () => {
    confirmations += 1
    return "accepted"
  }

  await expectFailure(() => core.complete({
    executionToken: started.executionToken,
    outcome: "done" as CompletionKind,
  }, confirm), "INVALID_ARGUMENT")
  equal(confirmations, 0)
  deepEqual(core.getSnapshot(), started)

  await core.complete({ executionToken: started.executionToken, outcome: "failed" }, confirm)
  equal(confirmations, 1)
})

test("方法返回值与 getSnapshot 的副本不能修改内部执行状态", async () => {
  const core = createRunCore("run-return-isolation")
  const started = await core.start(accept)
  const expected = { ...started }
  const returned = started as unknown as Record<string, unknown>
  returned.runID = "forged-run"
  returned.state = "completed"
  returned.executionToken = null
  returned.suspendRequested = true
  returned.outcome = "cancelled"
  deepEqual(core.getSnapshot(), expected)

  const snapshot = core.getSnapshot()
  ok(snapshot)
  const mutableSnapshot = snapshot as unknown as Record<string, unknown>
  mutableSnapshot.executionToken = "forged-token"
  mutableSnapshot.suspendRequested = true
  deepEqual(core.getSnapshot(), expected)

  const completed = await core.complete({ executionToken: expected.executionToken, outcome: "succeeded" }, accept)
  equal(completed.outcome, "succeeded")
})

test("回调修改及保留 before 和 after 副本，不会改变已安装状态", async () => {
  const core = createRunCore("run-callback-isolation")
  const started = await core.start(accept)
  let retained: TransitionProposal | undefined

  const requested = await core.requestSuspend(async proposal => {
    retained = proposal
    ok(proposal.before)
    const before = proposal.before as unknown as Record<string, unknown>
    const after = proposal.after as unknown as Record<string, unknown>
    before.executionToken = "callback-old-token"
    after.executionToken = "callback-new-token"
    after.state = "completed"
    after.outcome = "cancelled"
    return "accepted"
  })

  deepEqual(requested, { ...started, suspendRequested: true })
  await Promise.resolve()
  ok(retained)
  const after = retained.after as unknown as Record<string, unknown>
  after.runID = "late-run"
  after.suspendRequested = false
  deepEqual(core.getSnapshot(), requested)

  const suspended = await core.suspend(started.executionToken, accept)
  equal(suspended.state, "suspended")
})

test("不同 Run 的生命周期和完成结果相互独立", async () => {
  const first = createRunCore("run-independent-first")
  const second = createRunCore("run-independent-second")
  const firstStarted = await first.start(accept)
  equal(second.getSnapshot(), null)
  const secondStarted = await second.start(accept)
  notEqual(firstStarted.executionToken, secondStarted.executionToken)

  await first.complete({ executionToken: firstStarted.executionToken, outcome: "cancelled" }, accept)
  deepEqual(second.getSnapshot(), secondStarted)
  await second.requestSuspend(accept)
  equal((await second.suspend(secondStarted.executionToken, accept)).state, "suspended")
  equal(first.getSnapshot()?.state, "completed")
})
