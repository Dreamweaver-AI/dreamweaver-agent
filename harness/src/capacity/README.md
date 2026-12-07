# Capacity Host

状态：已实现本地节点装配、持久登记、纯准备、带 Run 业务资格的 Driver 工作及受管理的 Capacity execute/reconcile 调用；报告结果的统一接纳留待后续任务。

职责依据：[DESIGN D01](../../../doc/v1/DESIGN.md#D01)。本目录提供通用能力接入接缝。

## 职责

- 装配固定版本的定义、策略及依赖工厂。
- 执行输入输出校验、授权、纯准备和报告验证。
- 托管 execute/reconcile、依赖创建释放及调用上下文。

## 内部边界

- 返回报告及验证依据，不直接提交 Run/Action 终态或迁移 Core。
- 检查点与业务报告通过 Engine 管理的提交入口处理。
- 首版不在此实现具体记忆、上下文、模型或工具策略。

## 允许依赖

- 共享 `contract`、`persistence` 和 `evolution` 的私有入口。
- 版本解析只能影响尚未接管的选择；已有请求使用固定 Ref。
- 不导入 Engine、Message 或根公共 `index.ts`；所需处理入口由装配注入。

## 主要任务

- 建立注册、纯校验作业和固定策略装配。
- 注入每阶段依赖，提供受约束的检查点和观察接缝。
- 统一 Report 验证及恢复核对，不推断任意副作用可安全重试。

`node.ts` 固定注册时的 Agent/Capacity/Policy 和 DependencyBinding 函数引用，绑定原实现对象以保留方法的 `this`；Ref 单独复制为快照，只向协调端发送类型、固定 Ref 及配置。注册限于启动前，重复类型/Ref、缺少必需函数/Binding 或所选 Policy 会拒绝。输入/输出校验使用本地精确 Ref，参数复制后调用；初始 frame 的 Driver 工作在节点调用 `advance`，也复制输入并回报决策。校验和 Driver 路径不创建 Capacity 依赖或调用 execute/reconcile。

SDK 复制所选 Policy config 后，逐份按 canonical JSON 的 UTF-8 字节检查 `maxValueBytes`，大于拒绝、等于允许。bootstrap 将公布限制注入 `NodeService.register`，服务端在原回执分支之后、新写入之前再检查。降限后仍有效会话的同参重投保留原回执，新登记按新限制执行；认证和独立的 `maxPayloadBytes` 门禁仍适用。完整业务数据上限与背压归 T20。

`coordinator.ts` 的私有 `NodeService` 集中构造并提交目录/会话、领取和回报原子集合。根 submit 与 frame 用例由 Engine 构造，节点通过本模块领取校验和 Driver 作业。校验的总 deadline 首次固定，替换作业不重新计时。完整载荷、原主体、固定 Ref、Run/frame、assignment 代次及 incarnation 按作业类型核对；领取和报告回执使用现有 history 语义身份及精确比较规则。短分配用于关联本轮工作，并非 T07 完整业务租约。

本阶段 stop/Session.close 清理节点轮询、心跳、等待、连接和节点会话；业务 Context、drain/interrupt 的完整状态机归 T19。实施见 [TASKS](../../../doc/v1/TASKS.md)，方法绑定与配置限制的证据见 [T04 复审修复记录](../../../doc/v1/reports/t04-review-fixes-2026-10-27.md)。

Run start、Driver 和完成确认的内部工作关联独立业务资格；本地按请求发送时刻和实际授予时长计算保守截止，断连后须重验才能继续。该阶段尚无 Capacity 业务 Context 或 Action 派发，详见 [T07 阶段记录](../../../doc/v1/reports/t07-stage-2026-10-27.md)。

T08 阶段的纯准备在节点执行同步 rewrite、固定 Capacity 输入校验和策略授权，结论与原主体、frame、完整请求及分配关联；异步授权等待不占 Driver 槽。证据见 [阶段记录](../../../doc/v1/reports/t08-stage-2026-10-27.md)。

T09 阶段对每次 execute/reconcile 注入独立依赖，在授权或工厂等待后重验资格；execute 必须先持久确认派发意图。检查点按原身份保存或核对；报告暂存等待统一接纳，详见 [阶段记录](../../../doc/v1/reports/t09-stage-2026-10-27.md)。

T10 阶段以固定 Capacity 输出约束和策略验证成功报告；核对返回 retryable 时仅在同一有效 Attempt、预算与取消条件允许且依据通过结构检查后继续 execute。证据见 [阶段记录](../../../doc/v1/reports/t10-stage-2026-10-27.md)。

T11/T12 贯通批量等待和取消信号。新业务操作按有效取消屏障和资格裁定；已派发请求仍可能完成，其合法报告可作为非权威观察。节点生命周期完整 drain/interrupt 仍属 T19。
