import { isDeepStrictEqual } from "node:util"
import type {
  ConfirmationDecision,
  ConfirmTransition,
  TransitionProposal,
} from "../../../src/confirmation.js"
import { CoreError } from "../../../src/errors.js"
import { createRunCore, restoreRunCore, type RunCore } from "../../../src/run-core.js"
import type { CoreSnapshot } from "../../../src/types.js"

/** 脚本执行的业务检查点，全部为可序列化数据，不依赖执行者令牌或闭包。 */
export interface ScenarioCheckpoint {
  cursor: number
  values: Record<string, string | number | boolean | null>
  completedSteps: string[]
}

/** 消息按稳定的 Run 身份关联，接收方挂起时不需要执行令牌。 */
export interface ScenarioMessage {
  messageID: string
  fromRunID: string
  toRunID: string
  value: number
}

/** 模拟 Harness 的存储记录；业务字段均放在五字段 Core 快照之外。 */
export interface ScenarioRecord {
  snapshot: CoreSnapshot
  checkpoint: ScenarioCheckpoint
  waitingFor: string[]
  inbox: ScenarioMessage[]
  consumedMessageIDs: string[]
  result: number | null
  error: string | null
}

/** 随一次生命周期交接共同提交的业务更新。 */
export interface ScenarioUpdate {
  checkpoint?: ScenarioCheckpoint
  waitingFor?: string[]
  consumeMessageIDs?: string[]
  result?: number | null
  error?: string | null
  messages?: ScenarioMessage[]
}

/** 测试控制点：拒绝是不可逆的终止，之后 commit 也不能迟到写入。 */
export interface ScenarioOperation {
  readonly proposal: TransitionProposal
  commit(): "accepted" | "rejected"
  reject(): "rejected"
}

/** 仅用于测试自有格式的序列化，重建时仍通过真实 Core 校验快照。 */
interface StoredScenarioState {
  records: [string, ScenarioRecord][]
  operations: [string, ConfirmationDecision][]
}

/** 模拟存储边界，输入、读取和重建都不共享对象引用。 */
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * 测试专用的共享 Harness：同一实例管理多个真实 Core 句柄。
 * 内存事务用一次 Map 替换模拟原子性，验证交接协议，不代表真实数据库保证。
 * 脚本推进和故障发生时机由测试显式控制，不引入后台调度或 sleep。
 */
export class ScenarioHarness {
  private readonly handles = new Map<string, RunCore>()
  private records = new Map<string, ScenarioRecord>()
  private readonly operations = new Map<string, ConfirmationDecision>()
  private calls = 0

  /** 外部确认实际调用次数，用于识别重复执行或错误重试。 */
  get confirmationCalls(): number {
    return this.calls
  }

  /** 创建新 Run，避免测试意外覆盖同一 Harness 已有的执行。 */
  create(runID: string): RunCore {
    if (this.handles.has(runID) || this.records.has(runID)) {
      throw new Error(`Run 已存在：${runID}`)
    }
    const core = createRunCore(runID)
    this.handles.set(runID, core)
    return core
  }

  /** 为序列化后重新加载的记录附加新句柄，不恢复活动态或未知交接。 */
  restore(runID: string): RunCore {
    if (this.handles.has(runID)) throw new Error(`Run 已附加句柄：${runID}`)
    const core = restoreRunCore(this.read(runID).snapshot)
    this.handles.set(runID, core)
    return core
  }

  /** 只取得本 Harness 已创建或重建的句柄。 */
  core(runID: string): RunCore {
    const core = this.handles.get(runID)
    if (core === undefined) throw new Error(`Run 没有附加句柄：${runID}`)
    return core
  }

  /** 读取存储副本，测试脚本须显式交接后才能保存修改。 */
  read(runID: string): ScenarioRecord {
    const record = this.records.get(runID)
    if (record === undefined) throw new Error(`Run 尚无已提交记录：${runID}`)
    return copy(record)
  }

  /** 未知或尚不存在的提交不能被当成拒绝证据。 */
  decision(operationID: string): ConfirmationDecision {
    return this.operations.get(operationID) ?? "unknown"
  }

  /**
   * 构建真实 Core 使用的确认函数；默认提交，可在 decide 中注入故障和门闩。
   * 业务补丁预先复制，但提交时读取当前信箱，保留确认窗口中到达的消息。
   */
  confirm(
    update: ScenarioUpdate = {},
    decide?: (operation: ScenarioOperation) => Promise<ConfirmationDecision>,
  ): ConfirmTransition {
    const patch = copy(update)
    return async proposal => {
      this.calls += 1
      const operation = this.prepare(copy(proposal), patch)
      return decide === undefined ? operation.commit() : decide(operation)
    }
  }

  /** 外部事实可以先到信箱；来源可以是另一个 Run，也可以是用户或工具。 */
  deliver(message: ScenarioMessage): void {
    const next = new Map(this.records)
    this.appendMessage(next, copy(message))
    this.records = next
  }

  /** 唤醒条件完全由 Harness 计算，终态或尚未挂起时不派发执行。 */
  ready(runID: string): boolean {
    const record = this.read(runID)
    return record.snapshot.state === "suspended" &&
      record.waitingFor.length > 0 &&
      record.waitingFor.every(source => record.inbox.some(message => message.fromRunID === source))
  }

  /**
   * 尝试恢复一次；确认仍进行时保留信箱，交接结束后可重查条件。
   * 消息由后续业务步骤确认消费，不因一次 BUSY 或恢复尝试而丢弃。
   */
  async wake(runID: string): Promise<boolean> {
    if (!this.ready(runID)) return false
    try {
      await this.core(runID).resume(this.confirm())
      return true
    } catch (error) {
      if (error instanceof CoreError && error.code === "TRANSITION_BUSY") return false
      throw error
    }
  }

  /** 序列化整个存储，不保存句柄、执行函数或待提交操作的闭包。 */
  exportState(): string {
    const state: StoredScenarioState = {
      records: [...this.records],
      operations: [...this.operations],
    }
    return JSON.stringify(state)
  }

  /** 加载测试自己生成的数据；调用 restore 后才会获得新的 Core 句柄。 */
  static fromState(serialized: string): ScenarioHarness {
    const state = JSON.parse(serialized) as StoredScenarioState
    const harness = new ScenarioHarness()
    harness.records = new Map(copy(state.records))
    for (const [id, decision] of state.operations) harness.operations.set(id, decision)
    return harness
  }

  /** 准备操作但不提前安装快照、检查点或消息。 */
  private prepare(proposal: TransitionProposal, patch: ScenarioUpdate): ScenarioOperation {
    const id = proposal.operationID
    const runID = proposal.after.runID
    if (!this.operations.has(id)) this.operations.set(id, "unknown")

    return {
      get proposal() { return copy(proposal) },
      commit: () => {
        const status = this.decision(id)
        // 回执已终结时不重放；尤其 rejected 后永远不能迟到提交。
        if (status !== "unknown") return status
        const current = this.records.get(runID)
        if (!isDeepStrictEqual(current?.snapshot ?? null, proposal.before)) {
          this.operations.set(id, "rejected")
          return "rejected"
        }

        const next = new Map(this.records)
        const record: ScenarioRecord = current === undefined ? {
          snapshot: copy(proposal.after),
          checkpoint: { cursor: 0, values: {}, completedSteps: [] },
          waitingFor: [],
          inbox: [],
          consumedMessageIDs: [],
          result: null,
          error: null,
        } : { ...copy(current), snapshot: copy(proposal.after) }
        if (patch.checkpoint !== undefined) record.checkpoint = copy(patch.checkpoint)
        if (patch.waitingFor !== undefined) record.waitingFor = copy(patch.waitingFor)
        if (patch.result !== undefined) record.result = patch.result
        if (patch.error !== undefined) record.error = patch.error
        if (patch.consumeMessageIDs !== undefined) {
          record.consumedMessageIDs = [...new Set([
            ...record.consumedMessageIDs,
            ...patch.consumeMessageIDs,
          ])]
          record.inbox = record.inbox.filter(message => !record.consumedMessageIDs.includes(message.messageID))
        }
        next.set(runID, record)

        // 所有目标都存在时才安装整份事务，拒绝时不会留下半份结果或消息。
        if (patch.messages?.some(message => !next.has(message.toRunID))) {
          this.operations.set(id, "rejected")
          return "rejected"
        }
        for (const message of patch.messages ?? []) this.appendMessage(next, copy(message))
        this.records = next
        this.operations.set(id, "accepted")
        return "accepted"
      },
      reject: () => {
        if (this.decision(id) === "accepted") throw new Error("已提交的操作不能再被宣称未提交。")
        this.operations.set(id, "rejected")
        return "rejected"
      },
    }
  }

  /** messageID 在目标信箱及已消费记录中去重，重复投递不产生第二次输入。 */
  private appendMessage(records: Map<string, ScenarioRecord>, message: ScenarioMessage): void {
    const record = records.get(message.toRunID)
    if (record === undefined) throw new Error(`消息目标没有已提交记录：${message.toRunID}`)
    if (record.inbox.some(item => item.messageID === message.messageID) ||
      record.consumedMessageIDs.includes(message.messageID)) return
    records.set(message.toRunID, { ...record, inbox: [...record.inbox, message] })
  }
}
