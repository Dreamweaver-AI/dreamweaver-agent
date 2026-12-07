import { deepEqual, equal, notEqual, ok, rejects, throws } from "node:assert/strict"
import { test } from "node:test"
import type {
  ConfirmationDecision,
  ConfirmTransition,
  ResolutionDecision,
  TransitionProposal,
} from "../src/confirmation.js"
import { CoreError, type CoreErrorCode } from "../src/errors.js"
import { createRunCore } from "../src/run-core.js"
import type { CoreSnapshot, ExecutionToken } from "../src/types.js"

const accept: ConfirmTransition = async () => "accepted"

/** 由测试显式结束确认，避免依赖定时器或调度速度制造并发。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

function assertCoreError(error: unknown, code: CoreErrorCode): asserts error is CoreError {
  ok(error instanceof CoreError)
  equal(error.code, code)
}

function hasCode(code: CoreErrorCode) {
  return (error: unknown) => {
    assertCoreError(error, code)
    return true
  }
}

/** 保留确认提案，以验证显式解决使用最初的候选状态和令牌。 */
function captureUnknown() {
  let proposal: TransitionProposal | undefined
  const confirm: ConfirmTransition = async received => {
    proposal = received
    return "unknown"
  }
  return {
    confirm,
    getProposal() {
      ok(proposal)
      return proposal
    },
  }
}

test("确认未结束时只暴露旧快照，并拒绝所有并发写入与提前解决", async () => {
  const core = createRunCore("run-confirming")
  const gate = deferred<ConfirmationDecision>()
  let operationID: string | undefined
  const starting = core.start(proposal => {
    operationID = proposal.operationID
    return gate.promise
  })

  equal(core.getSnapshot(), null)
  ok(operationID)
  const pendingID = operationID
  await rejects(core.start(accept), hasCode("TRANSITION_BUSY"))
  await rejects(core.requestSuspend(accept), hasCode("TRANSITION_BUSY"))
  await rejects(core.suspend("stale-token" as ExecutionToken, accept), hasCode("TRANSITION_BUSY"))
  await rejects(core.resume(accept), hasCode("TRANSITION_BUSY"))
  await rejects(
    core.complete({ executionToken: null, outcome: "cancelled" }, accept),
    hasCode("TRANSITION_BUSY"),
  )
  throws(() => core.resolveTransition(pendingID, "accepted"), hasCode("TRANSITION_BUSY"))

  gate.resolve("accepted")
  const started = await starting
  equal(started.state, "started")
  deepEqual(core.getSnapshot(), started)
})

test("确认回调重入同一句柄时立即拒绝，不会排队等待自身确认", async () => {
  const core = createRunCore("run-callback-reentry")

  const started = await core.start(async proposal => {
    equal(core.getSnapshot(), null)
    throws(
      () => core.resolveTransition(proposal.operationID, "rejected"),
      hasCode("TRANSITION_BUSY"),
    )
    await rejects(core.start(accept), hasCode("TRANSITION_BUSY"))
    await rejects(core.requestSuspend(accept), hasCode("TRANSITION_BUSY"))
    return "accepted"
  })

  equal(started.state, "started")
})

test("完成参数的 getter 执行前已互斥，重入不能改变正在准备的迁移", async () => {
  const core = createRunCore("run-getter-reentry")
  const started = await core.start(accept)
  const reentryChecks: Promise<void>[] = []
  const input = {
    get executionToken() {
      reentryChecks.push(rejects(core.requestSuspend(accept), hasCode("TRANSITION_BUSY")))
      throws(() => core.resolveTransition("not-created-yet", "accepted"), hasCode("TRANSITION_BUSY"))
      deepEqual(core.getSnapshot(), started)
      return started.executionToken
    },
    get outcome(): "succeeded" {
      reentryChecks.push(rejects(core.suspend(started.executionToken, accept), hasCode("TRANSITION_BUSY")))
      return "succeeded"
    },
  }

  const completed = await core.complete(input, accept)
  await Promise.all(reentryChecks)
  equal(completed.state, "completed")
  equal(completed.outcome, "succeeded")
})

test("准备阶段的参数 getter 抛错归为非法参数，保留 cause 与原状态并释放互斥", async () => {
  const core = createRunCore("run-getter-failure")
  const started = await core.start(accept)
  const cause = new Error("读取完成参数失败")
  let confirmationCalls = 0

  await rejects(
    core.complete({
      get executionToken(): ExecutionToken {
        throw cause
      },
      outcome: "succeeded",
    }, async () => {
      confirmationCalls += 1
      return "accepted"
    }),
    error => {
      assertCoreError(error, "INVALID_ARGUMENT")
      equal(error.cause, cause)
      return true
    },
  )

  equal(confirmationCalls, 0)
  deepEqual(core.getSnapshot(), started)
  equal((await core.requestSuspend(accept)).suspendRequested, true)
})

test("参数 getter 抛出的结果不明错误不能伪装成真实待解决交接", async () => {
  const core = createRunCore("run-getter-forged-unknown")
  const started = await core.start(accept)
  const cause = new CoreError("CONFIRMATION_UNKNOWN", "外部 getter 伪装交接错误", {
    operationID: "forged-operation",
  })
  let confirmationCalls = 0

  await rejects(
    core.complete({
      executionToken: started.executionToken,
      get outcome(): "succeeded" {
        throw cause
      },
    }, async () => {
      confirmationCalls += 1
      return "accepted"
    }),
    error => {
      assertCoreError(error, "INVALID_ARGUMENT")
      equal(error.cause, cause)
      equal(error.operationID, undefined)
      return true
    },
  )

  equal(confirmationCalls, 0)
  deepEqual(core.getSnapshot(), started)
  throws(() => core.resolveTransition("forged-operation", "accepted"), hasCode("INVALID_TRANSITION"))
  equal((await core.suspend(started.executionToken, accept)).state, "suspended")
})

test("撤销的 Proxy 在参数形状检查时抛错也归为非法参数，且句柄不会被锁住", async () => {
  const core = createRunCore("run-revoked-input")
  const started = await core.start(accept)
  const { proxy, revoke } = Proxy.revocable({
    executionToken: started.executionToken,
    outcome: "succeeded" as const,
  }, {})
  revoke()
  let confirmationCalls = 0

  // Array.isArray 本身就会对已撤销的 Proxy 抛错，不能只保护后面的字段读取。
  await rejects(core.complete(proxy, async () => {
    confirmationCalls += 1
    return "accepted"
  }), error => {
    assertCoreError(error, "INVALID_ARGUMENT")
    ok(error.cause instanceof TypeError)
    return true
  })

  equal(confirmationCalls, 0)
  deepEqual(core.getSnapshot(), started)
  equal((await core.complete({ executionToken: started.executionToken, outcome: "succeeded" }, accept)).state, "completed")
})

test("迁移校验失败释放互斥且不调用确认，后续合法操作仍然成功", async () => {
  const core = createRunCore("run-validation-failure")
  let confirmationCalls = 0
  const confirm: ConfirmTransition = async () => {
    confirmationCalls += 1
    return "accepted"
  }

  await rejects(core.resume(confirm), hasCode("INVALID_TRANSITION"))
  equal(confirmationCalls, 0)
  const started = await core.start(accept)
  await rejects(core.suspend("wrong-token" as ExecutionToken, confirm), hasCode("INVALID_EXECUTION_TOKEN"))
  equal(confirmationCalls, 0)
  deepEqual(core.getSnapshot(), started)
  equal((await core.suspend(started.executionToken, accept)).state, "suspended")
})

test("明确拒绝保留旧快照并释放互斥，可以发起新的交接", async () => {
  const core = createRunCore("run-known-rejection")
  const started = await core.start(accept)
  let rejectedID: string | undefined

  await rejects(core.suspend(started.executionToken, async proposal => {
    rejectedID = proposal.operationID
    return "rejected"
  }), error => {
    assertCoreError(error, "CONFIRMATION_REJECTED")
    equal(error.operationID, rejectedID)
    return true
  })

  deepEqual(core.getSnapshot(), started)
  ok(rejectedID)
  const settledID = rejectedID
  throws(() => core.resolveTransition(settledID, "accepted"), hasCode("INVALID_TRANSITION"))
  equal((await core.suspend(started.executionToken, accept)).state, "suspended")
})

test("结果不明冻结所有写入，错误的操作 ID 或解决结果都不会解锁", async () => {
  const core = createRunCore("run-unknown-lock")
  const started = await core.start(accept)
  const unknown = captureUnknown()
  await rejects(core.suspend(started.executionToken, unknown.confirm), hasCode("CONFIRMATION_UNKNOWN"))
  const proposal = unknown.getProposal()

  throws(() => core.resolveTransition("wrong-operation", "accepted"), hasCode("INVALID_ARGUMENT"))
  throws(
    () => core.resolveTransition(proposal.operationID, "unknown" as ResolutionDecision),
    hasCode("INVALID_ARGUMENT"),
  )
  await rejects(core.start(accept), hasCode("TRANSITION_BUSY"))
  await rejects(core.requestSuspend(accept), hasCode("TRANSITION_BUSY"))
  await rejects(core.suspend(started.executionToken, accept), hasCode("TRANSITION_BUSY"))
  await rejects(core.resume(accept), hasCode("TRANSITION_BUSY"))
  await rejects(
    core.complete({ executionToken: started.executionToken, outcome: "succeeded" }, accept),
    hasCode("TRANSITION_BUSY"),
  )
  deepEqual(core.getSnapshot(), started)

  deepEqual(core.resolveTransition(proposal.operationID, "accepted"), proposal.after)
  equal(core.getSnapshot()?.state, "suspended")
})

test("接受结果不明的开始时安装原候选令牌，且同一操作只能解决一次", async () => {
  const core = createRunCore("run-unknown-start")
  const unknown = captureUnknown()

  await rejects(core.start(unknown.confirm), error => {
    assertCoreError(error, "CONFIRMATION_UNKNOWN")
    equal(error.operationID, unknown.getProposal().operationID)
    return true
  })
  const proposal = unknown.getProposal()
  equal(core.getSnapshot(), null)

  const resolved = core.resolveTransition(proposal.operationID, "accepted")
  deepEqual(resolved, proposal.after)
  ok(resolved)
  equal(resolved.executionToken, proposal.after.executionToken)
  throws(() => core.resolveTransition(proposal.operationID, "accepted"), hasCode("INVALID_TRANSITION"))

  ok(resolved.executionToken)
  equal((await core.suspend(resolved.executionToken, accept)).state, "suspended")
})

test("拒绝结果不明的开始后仍无快照，重试产生新的操作和执行令牌", async () => {
  const core = createRunCore("run-rejected-unknown-start")
  const unknown = captureUnknown()
  await rejects(core.start(unknown.confirm), hasCode("CONFIRMATION_UNKNOWN"))
  const original = unknown.getProposal()

  equal(core.resolveTransition(original.operationID, "rejected"), null)
  equal(core.getSnapshot(), null)
  let retryID: string | undefined
  const started = await core.start(async proposal => {
    retryID = proposal.operationID
    return "accepted"
  })
  notEqual(retryID, original.operationID)
  notEqual(started.executionToken, original.after.executionToken)
})

test("回调抛错或返回非法值都保留原因并冻结，不能误当成已明确拒绝", async () => {
  const causes: unknown[] = [
    new CoreError("CONFIRMATION_REJECTED", "外部异常不证明未提交"),
    { invalid: "decision" },
  ]

  for (const [index, cause] of causes.entries()) {
    const core = createRunCore(`run-unknown-cause-${index}`)
    let operationID: string | undefined
    const confirm = (async (proposal: TransitionProposal) => {
      operationID = proposal.operationID
      if (index === 0) throw cause
      return cause
    }) as unknown as ConfirmTransition

    await rejects(core.start(confirm), error => {
      assertCoreError(error, "CONFIRMATION_UNKNOWN")
      equal(error.cause, cause)
      equal(error.operationID, operationID)
      return true
    })
    await rejects(core.start(accept), hasCode("TRANSITION_BUSY"))
    ok(operationID)
    equal(core.resolveTransition(operationID, "rejected"), null)
    equal((await core.start(accept)).state, "started")
  }
})

test("旧操作的迟到解决不能替代当前结果不明的交接", async () => {
  const core = createRunCore("run-late-resolution")
  const first = captureUnknown()
  await rejects(core.start(first.confirm), hasCode("CONFIRMATION_UNKNOWN"))
  const firstProposal = first.getProposal()
  core.resolveTransition(firstProposal.operationID, "rejected")

  const second = captureUnknown()
  await rejects(core.start(second.confirm), hasCode("CONFIRMATION_UNKNOWN"))
  const secondProposal = second.getProposal()
  notEqual(firstProposal.operationID, secondProposal.operationID)
  throws(
    () => core.resolveTransition(firstProposal.operationID, "accepted"),
    hasCode("INVALID_ARGUMENT"),
  )
  equal(core.getSnapshot(), null)
  await rejects(core.start(accept), hasCode("TRANSITION_BUSY"))
  deepEqual(core.resolveTransition(secondProposal.operationID, "accepted"), secondProposal.after)
})

test("已经请求挂起的活动状态仍优先检查互斥，不绕过正在确认的完成", async () => {
  const core = createRunCore("run-idempotent-busy")
  const started = await core.start(accept)
  const requested = await core.requestSuspend(accept)
  const gate = deferred<ConfirmationDecision>()
  const completing = core.complete({ executionToken: started.executionToken, outcome: "succeeded" }, () => gate.promise)

  await rejects(core.requestSuspend(accept), hasCode("TRANSITION_BUSY"))
  deepEqual(core.getSnapshot(), requested)
  gate.resolve("accepted")
  equal((await completing).state, "completed")
})

test("不同 Run 的确认互不阻塞，一个挂起的确认不影响另一个 Run", async () => {
  const first = createRunCore("run-independent-first")
  const second = createRunCore("run-independent-second")
  const gate = deferred<ConfirmationDecision>()
  const pending = first.start(() => gate.promise)

  const started = await second.start(accept)
  equal((await second.complete({ executionToken: started.executionToken, outcome: "succeeded" }, accept)).state, "completed")
  equal(first.getSnapshot(), null)
  gate.resolve("accepted")
  equal((await pending).state, "started")
})

test("确认与返回对象的迟到修改不会污染已经解决的状态或后续迁移", async () => {
  const core = createRunCore("run-retained-proposal")
  const unknown = captureUnknown()
  await rejects(core.start(unknown.confirm), hasCode("CONFIRMATION_UNKNOWN"))
  const proposal = unknown.getProposal()
  const originalAfter = { ...proposal.after }
  const originalID = proposal.operationID
  const resolved = core.resolveTransition(originalID, "accepted")
  ok(resolved?.executionToken)
  const token = resolved.executionToken

  // 模拟 JavaScript 调用方绕过 readonly，迟到修改保留的外部副本。
  const mutate = (snapshot: CoreSnapshot) => {
    const mutable = snapshot as unknown as Record<string, unknown>
    mutable.executionToken = "forged-token"
    mutable.state = "completed"
    mutable.outcome = "failed"
  }
  mutate(proposal.after)
  mutate(resolved)
  deepEqual(core.getSnapshot(), originalAfter)

  const suspended = await core.suspend(token, accept)
  mutate(proposal.after)
  deepEqual(core.getSnapshot(), suspended)
  throws(() => core.resolveTransition(originalID, "accepted"), hasCode("INVALID_TRANSITION"))
})
