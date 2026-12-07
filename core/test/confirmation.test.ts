import {
  deepEqual,
  doesNotThrow,
  equal,
  notStrictEqual,
  ok,
  rejects,
  throws,
} from "node:assert/strict"
import { test } from "node:test"
import {
  assertResolutionDecision,
  confirmTransition,
  type ConfirmTransition,
  type TransitionProposal,
} from "../src/confirmation.js"
import { CoreError, type CoreErrorCode } from "../src/errors.js"
import type { ExecutionToken, RunID } from "../src/types.js"

// 样例直接构造品牌值，测试不依赖尚未实现的句柄或令牌工厂。
const runID = "run-confirmation" as RunID
const executionToken = "execution-confirmation" as ExecutionToken

function makeProposal(): TransitionProposal {
  return {
    operationID: "operation-confirmation",
    action: "requestSuspend",
    before: {
      runID,
      state: "started",
      executionToken,
      suspendRequested: false,
      outcome: null,
    },
    after: {
      runID,
      state: "started",
      executionToken,
      suspendRequested: true,
      outcome: null,
    },
  }
}

function assertCoreError(
  error: unknown,
  code: CoreErrorCode,
  operationID?: string,
): asserts error is CoreError {
  ok(error instanceof CoreError)
  equal(error.code, code)
  if (operationID !== undefined) equal(error.operationID, operationID)
}

// 模拟 JavaScript 调用方绕过 readonly 后修改回调参数。
type MutableProposal = {
  operationID: string
  action: string
  before: Record<string, unknown> | null
  after: Record<string, unknown>
}

test("明确接受交接时正常返回，并且只调用一次确认函数", async () => {
  const proposal = makeProposal()
  let calls = 0

  await confirmTransition(proposal, async received => {
    calls += 1
    deepEqual(received, proposal)
    return "accepted"
  })

  equal(calls, 1)
  deepEqual(proposal, makeProposal())
})

test("明确拒绝保持 REJECTED，不会被包装成 UNKNOWN", async () => {
  await rejects(
    confirmTransition(makeProposal(), async () => "rejected"),
    error => {
      assertCoreError(error, "CONFIRMATION_REJECTED")
      return true
    },
  )
})

test("明确返回 unknown 时携带可供后续解决的操作 ID", async () => {
  const proposal = makeProposal()

  await rejects(confirmTransition(proposal, async () => "unknown"), error => {
    assertCoreError(error, "CONFIRMATION_UNKNOWN", proposal.operationID)
    return true
  })
})

test("同步抛错按 UNKNOWN 处理并保留原始异常", async () => {
  const proposal = makeProposal()
  const cause = new Error("确认过程中断，无法确定是否提交")
  const confirm: ConfirmTransition = () => {
    throw cause
  }

  await rejects(confirmTransition(proposal, confirm), error => {
    assertCoreError(error, "CONFIRMATION_UNKNOWN", proposal.operationID)
    equal(error.cause, cause)
    return true
  })
})

test("异步拒绝按 UNKNOWN 处理并保留原始异常", async () => {
  const proposal = makeProposal()
  const cause = new Error("确认响应丢失")

  await rejects(
    confirmTransition(proposal, async () => {
      await Promise.resolve()
      throw cause
    }),
    error => {
      assertCoreError(error, "CONFIRMATION_UNKNOWN", proposal.operationID)
      equal(error.cause, cause)
      return true
    },
  )
})

test("回调抛出的 REJECTED 错误也不能证明交接未提交", async () => {
  const proposal = makeProposal()
  const cause = new CoreError("CONFIRMATION_REJECTED", "外部抛出的拒绝错误")

  await rejects(
    confirmTransition(proposal, async () => {
      throw cause
    }),
    error => {
      assertCoreError(error, "CONFIRMATION_UNKNOWN", proposal.operationID)
      equal(error.cause, cause)
      return true
    },
  )
})

test("非 Error 抛出值仍作为原始 cause 保留", async () => {
  const proposal = makeProposal()
  const cause = { source: "external-confirmation", uncertain: true }

  await rejects(
    confirmTransition(proposal, async () => {
      throw cause
    }),
    error => {
      assertCoreError(error, "CONFIRMATION_UNKNOWN", proposal.operationID)
      equal(error.cause, cause)
      return true
    },
  )
})

test("违反返回值契约时统一报告 UNKNOWN，并原样保存返回值", async () => {
  // 自定义转换会抛错，避免测试只覆盖容易被拼成字符串的普通返回值。
  const unprintable = {
    [Symbol.toPrimitive]() {
      throw new Error("不能转换这个返回值")
    },
  }
  const invalidValues: unknown[] = [
    undefined,
    null,
    true,
    0,
    "ACCEPTED",
    "accepted ",
    { decision: "accepted" },
    ["accepted"],
    unprintable,
  ]

  for (const value of invalidValues) {
    const proposal = makeProposal()
    const confirm = (async () => value) as unknown as ConfirmTransition

    await rejects(confirmTransition(proposal, confirm), error => {
      assertCoreError(error, "CONFIRMATION_UNKNOWN", proposal.operationID)
      equal(error.cause, value)
      return true
    })
  }
})

test("非函数确认参数在调用前报告 INVALID_ARGUMENT", async () => {
  const proposal = makeProposal()

  await rejects(
    confirmTransition(proposal, null as unknown as ConfirmTransition),
    error => {
      assertCoreError(error, "INVALID_ARGUMENT", proposal.operationID)
      return true
    },
  )
})

test("回调拿到独立的提案以及 before 和 after 快照", async () => {
  const proposal = makeProposal()

  await confirmTransition(proposal, async received => {
    deepEqual(received, proposal)
    notStrictEqual(received, proposal)
    notStrictEqual(received.before, proposal.before)
    notStrictEqual(received.after, proposal.after)
    return "accepted"
  })
})

test("允许回调修改复制对象，但不会污染原提案与快照", async () => {
  const proposal = makeProposal()

  await confirmTransition(proposal, async received => {
    const mutable = received as unknown as MutableProposal
    mutable.operationID = "changed-operation"
    mutable.action = "complete"
    ok(mutable.before)
    mutable.before.runID = "changed-run"
    mutable.before.executionToken = "changed-token"
    mutable.before.suspendRequested = true
    mutable.after.state = "completed"
    mutable.after.executionToken = null
    mutable.after.outcome = "cancelled"
    return "accepted"
  })

  deepEqual(proposal, makeProposal())
})

test("确认返回后保留并异步修改回调副本也不影响原快照", async () => {
  const proposal = makeProposal()
  let retained: MutableProposal | undefined

  await confirmTransition(proposal, async received => {
    retained = received as unknown as MutableProposal
    return "accepted"
  })
  await Promise.resolve()
  ok(retained)
  retained.operationID = "late-operation"
  ok(retained.before)
  retained.before.suspendRequested = true
  retained.after.executionToken = "late-token"

  deepEqual(proposal, makeProposal())
})

test("回调篡改副本操作 ID 后抛错，错误仍指向原操作", async () => {
  const proposal = makeProposal()
  const cause = new Error("修改副本后确认中断")

  await rejects(
    confirmTransition(proposal, async received => {
      const mutable = received as unknown as MutableProposal
      mutable.operationID = "forged-operation"
      throw cause
    }),
    error => {
      assertCoreError(error, "CONFIRMATION_UNKNOWN", "operation-confirmation")
      equal(error.cause, cause)
      return true
    },
  )
  deepEqual(proposal, makeProposal())
})

test("回调篡改副本操作 ID 后返回 unknown，错误仍指向原操作", async () => {
  const proposal = makeProposal()

  await rejects(
    confirmTransition(proposal, async received => {
      const mutable = received as unknown as MutableProposal
      mutable.operationID = "forged-operation"
      return "unknown"
    }),
    error => {
      assertCoreError(error, "CONFIRMATION_UNKNOWN", "operation-confirmation")
      return true
    },
  )
})

test("首次开始允许 before 为 null，并保留独立的 after 快照", async () => {
  const proposal: TransitionProposal = {
    operationID: "operation-start",
    action: "start",
    before: null,
    after: {
      runID,
      state: "started",
      executionToken,
      suspendRequested: false,
      outcome: null,
    },
  }

  await confirmTransition(proposal, async received => {
    equal(received.before, null)
    deepEqual(received, proposal)
    notStrictEqual(received.after, proposal.after)
    return "accepted"
  })
})

test("显式解决结果只接受 accepted 与 rejected", () => {
  doesNotThrow(() => assertResolutionDecision("accepted"))
  doesNotThrow(() => assertResolutionDecision("rejected"))
})

test("非法解决结果报告 INVALID_ARGUMENT，而不是确认结果不明", () => {
  const invalidValues: unknown[] = [
    "unknown",
    "ACCEPTED",
    "accepted ",
    undefined,
    null,
    false,
    0,
    { decision: "accepted" },
    ["accepted"],
  ]

  for (const value of invalidValues) {
    throws(() => assertResolutionDecision(value), error => {
      assertCoreError(error, "INVALID_ARGUMENT")
      return true
    })
  }
})
