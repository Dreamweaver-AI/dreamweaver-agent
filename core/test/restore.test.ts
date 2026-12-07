import { deepEqual, equal, ok, throws } from "node:assert/strict"
import { test } from "node:test"
import { CoreError } from "../src/errors.js"
import { restoreRunCore } from "../src/run-core.js"
import type { CompletionKind } from "../src/types.js"

function suspendedSnapshot() {
  return {
    runID: "  restored-run  ",
    state: "suspended",
    executionToken: null,
    suspendRequested: false,
    outcome: null,
  }
}

function completedSnapshot(outcome: CompletionKind = "succeeded") {
  return { ...suspendedSnapshot(), state: "completed", outcome }
}

function expectInvalidSnapshot(value: unknown, cause?: unknown): void {
  throws(() => restoreRunCore(value), error => {
    ok(error instanceof CoreError)
    equal(error.code, "INVALID_SNAPSHOT")
    if (cause !== undefined) equal(error.cause, cause)
    return true
  })
}

test("普通对象中的挂起快照可以重建，原始 RunID 保持不变", () => {
  const snapshot = suspendedSnapshot()
  const core = restoreRunCore(snapshot)

  deepEqual(core.getSnapshot(), snapshot)
  equal(core.getSnapshot()?.runID, "  restored-run  ")
})

for (const outcome of ["succeeded", "failed", "cancelled"] as const) {
  test(`完成快照可以保留 ${outcome} 结果重建`, () => {
    const snapshot = completedSnapshot(outcome)
    deepEqual(restoreRunCore(snapshot).getSnapshot(), snapshot)
  })
}

test("接受 null 原型及冻结的五字段数据对象", () => {
  const plain = suspendedSnapshot()
  const noPrototype = Object.assign(Object.create(null), plain)

  deepEqual(restoreRunCore(noPrototype).getSnapshot(), plain)
  deepEqual(restoreRunCore(Object.freeze(suspendedSnapshot())).getSnapshot(), plain)
})

test("重建复制外部输入，之后修改源对象不会污染句柄", () => {
  const snapshot = suspendedSnapshot()
  const core = restoreRunCore(snapshot)
  snapshot.runID = "changed-run"
  snapshot.state = "completed"
  snapshot.suspendRequested = true

  deepEqual(core.getSnapshot(), suspendedSnapshot())
})

test("重建只附加已交回执行权的快照，恢复须显式调用", async () => {
  const core = restoreRunCore(suspendedSnapshot())
  await Promise.resolve()
  deepEqual(core.getSnapshot(), suspendedSnapshot())
  let confirmations = 0

  const resumed = await core.resume(async proposal => {
    confirmations += 1
    equal(proposal.action, "resume")
    deepEqual(proposal.before, suspendedSnapshot())
    return "accepted"
  })

  equal(confirmations, 1)
  equal(resumed.state, "resumed")
  ok(resumed.executionToken.length > 0)
})

test("重建不接受未开始数据、原始值、数组或自定义原型", () => {
  class CustomSnapshot {
    runID = "custom-run"
    state = "suspended"
    executionToken = null
    suspendRequested = false
    outcome = null
  }
  const values: unknown[] = [
    undefined,
    null,
    false,
    0,
    "snapshot",
    [],
    new Date(),
    new CustomSnapshot(),
    Object.assign(Object.create({ inherited: true }), suspendedSnapshot()),
  ]

  for (const value of values) expectInvalidSnapshot(value)
})

test("活动态快照不能通过重建取得新的执行权", () => {
  for (const state of ["started", "resumed"]) {
    expectInvalidSnapshot({
      ...suspendedSnapshot(),
      state,
      executionToken: "previous-process-token",
    })
  }
})

test("拒绝与挂起或完成态不匹配的字段组合", () => {
  const values: unknown[] = [
    { ...suspendedSnapshot(), state: "unknown" },
    { ...suspendedSnapshot(), runID: "" },
    { ...suspendedSnapshot(), runID: " \t\n " },
    { ...suspendedSnapshot(), runID: 1 },
    { ...suspendedSnapshot(), executionToken: "still-active" },
    { ...suspendedSnapshot(), executionToken: undefined },
    { ...suspendedSnapshot(), suspendRequested: true },
    { ...suspendedSnapshot(), suspendRequested: 0 },
    { ...suspendedSnapshot(), outcome: "succeeded" },
    { ...completedSnapshot(), executionToken: "still-active" },
    { ...completedSnapshot(), suspendRequested: true },
    { ...completedSnapshot(), outcome: null },
    { ...completedSnapshot(), outcome: "done" },
  ]

  for (const value of values) expectInvalidSnapshot(value)
})

test("重建快照必须恰好包含五个 own 字段", () => {
  for (const key of ["runID", "state", "executionToken", "suspendRequested", "outcome"]) {
    const snapshot = suspendedSnapshot() as Record<string, unknown>
    delete snapshot[key]
    expectInvalidSnapshot(snapshot)
  }
  expectInvalidSnapshot({ ...suspendedSnapshot(), checkpoint: {} })

  const withSymbol = suspendedSnapshot()
  Object.defineProperty(withSymbol, Symbol("extra"), { value: "hidden-extra" })
  expectInvalidSnapshot(withSymbol)
})

test("拒绝访问器字段且不执行 getter", () => {
  let getterCalls = 0
  const snapshot = suspendedSnapshot()
  Object.defineProperty(snapshot, "runID", {
    enumerable: true,
    get() {
      getterCalls += 1
      throw new Error("不应读取这个 getter")
    },
  })

  expectInvalidSnapshot(snapshot)
  equal(getterCalls, 0)
})

test("额外的访问器字段也不会执行 getter", () => {
  let getterCalls = 0
  const snapshot = suspendedSnapshot()
  Object.defineProperty(snapshot, "extra", {
    enumerable: false,
    get() {
      getterCalls += 1
      throw new Error("不应读取额外 getter")
    },
  })

  expectInvalidSnapshot(snapshot)
  equal(getterCalls, 0)
})

test("检查代理对象时发生异常，统一报告 INVALID_SNAPSHOT 并保留 cause", () => {
  const prototypeCause = new Error("无法取得原型")
  expectInvalidSnapshot(new Proxy(suspendedSnapshot(), {
    getPrototypeOf() { throw prototypeCause },
  }), prototypeCause)

  const keysCause = new Error("无法取得字段")
  expectInvalidSnapshot(new Proxy(suspendedSnapshot(), {
    ownKeys() { throw keysCause },
  }), keysCause)

  const descriptorCause = new Error("无法取得数据描述符")
  expectInvalidSnapshot(new Proxy(suspendedSnapshot(), {
    getOwnPropertyDescriptor() { throw descriptorCause },
  }), descriptorCause)
})

test("已撤销的代理也转换为带原始 cause 的快照错误", () => {
  const { proxy, revoke } = Proxy.revocable(suspendedSnapshot(), {})
  revoke()

  throws(() => restoreRunCore(proxy), error => {
    ok(error instanceof CoreError)
    equal(error.code, "INVALID_SNAPSHOT")
    ok(error.cause instanceof TypeError)
    return true
  })
})
