# Execution Engine

状态：已实现根 submit、Run 资格基础、首批 Capacity 接管、Action 受管理调用与检查点，以及基本持久查询与授权。统一报告结算、管理变更及活动 Core 冷恢复桥仍待后续任务。

职责依据：[DESIGN D01](../../../doc/v1/DESIGN.md#D01)。本目录负责权威运行用例的组合。

## 职责

- 管理 Run/frame/wait、Action/Attempt、执行资格和运行预算。
- 编排准备、派发、结果接纳、取消、核对和故障恢复。
- 决定 Run/Action 的权威推进与结果，组合既有 Core 生命周期。

## 内部边界

- Core 句柄和 token 留在协调端，不交给 Agent、Capacity 或公共客户端。
- 业务代码在事务外执行；权威结果通过 Persistence 的条件事务提交。
- Agent 决定业务编排，Engine 验证决策和接管条件。

## 允许依赖

- 共享 `contract`，以及 `message`、`capacity`、`persistence`、`evolution`。
- `package/core` 的约定入口，保持四态及受限恢复保证。
- 跨模块依赖使用私有入口，不经根公共 `index.ts`。

## 主要任务

- 贯通继续点、准备轮次、持久 frame 与原子结果提交。
- 落实执行资格、预算、等待、取消及 Core 恢复桥。
- 装配消息处理与能力调用，保留待核对事实和管理依据。

`index.ts` 的私有查询处理器复用协调存储，提供 Run、Action、命令、版本及历史查询；分页使用经认证的高水位游标，查询不执行业务写入。关联指标通过观察和历史读取。实施及尚未闭合的响应大小保证见 [T17 阶段记录](../../../doc/v1/reports/t17-2026-10-29.md)。

`createSubmitService` 从持久 pending 命令恢复准备，按固定 deadline 和默认指针 revision 重校验；单一调度器按复合键分批扫描并让出事件循环，等待者只核对自己的命令。接管事务同时写入 Run、待办、历史及原回执。请求体门禁、默认预算及调用不确定性的语义见 [CONTRACT §4.1](../../../doc/v1/CONTRACT.md#41-幂等范围)，验证见 [T05 复审修复记录](../../../doc/v1/reports/t05-review-fixes-2026-10-27.md)。

`createRunService` 是协调端私有用例：首次 start 将 Core 快照与原 operationID 证据、固定输入 frame、预算计数和 Driver 待办共同提交；节点只收到 frame 的只读数据。候选决策、输出校验作业和结论持久关联，合法 complete 的条件事务共同提交 frame 消费、Core complete、Run 结果及历史。Driver 或校验失败时保留 frame 并阻塞；首个 frame 的 Capacity dispatch 可经准备后整批接管，含 Agent Action 的决策仍整体阻塞。

运行调度按有界批次扫描并在批间让出事件循环。Core 交接结果 unknown 时隔离句柄，按原 operationID 核对持久证据，不以新 frame 或新 Core 掩盖不确定性。活动快照的受限冷恢复与隔离条件见 [T16 结项](../../../doc/v1/reports/t16-close-2026-10-29.md)。

T07 阶段引入 Run/Action 分离的资格存储和 Action Attempt 身份；初始 start、Driver 候选和无 Action complete 使用节点认领的 Run 资格与条件提交。节点保守期限、响应丢失重放与受控故障证据见 [阶段记录](../../../doc/v1/reports/t07-stage-2026-10-27.md)。取消及挂起句柄恢复的相关验收尚未完成，T07 不因此关闭。

T08 阶段持久保存首个 frame 的 dispatch 候选和固定期限，跨节点完成策略改写、目标解析及输入授权；满足条件后在一个 Core.suspend 事务中建立 Capacity Action、等待、预算和待办。后续 frame 的事实消费与重投尚未验收；详见 [阶段记录](../../../doc/v1/reports/t08-stage-2026-10-27.md)。

T09 阶段在 Action 认领时固定 Attempt，派发前条件提交意图与执行计数；检查点以原操作身份和 revision 条件保存。返回报告先持久暂存，尚不自动变成 Action 结果；详见 [阶段记录](../../../doc/v1/reports/t09-stage-2026-10-27.md)。

T10 阶段对已认证报告执行固定输出验证，将观察、指标、适用结果与事实条件提交；旧来源不获得结算资格。operator/remote 仅具备可信内部来源接缝，后续公开入口和子 Run 仍未完成。详见 [阶段记录](../../../doc/v1/reports/t10-stage-2026-10-27.md)。

T11 的结果和超时竞争固定唯一 winner，合法 suspended 快照可在正常协调服务重启后恢复；resume、新 frame 和计数共同提交。T12 的取消命令持久保存首因、取消屏障和清理待办，控制路径不调用 Driver；未决 Core 控制意图保持隔离。综合证据与限制见 [P2 汇总](../../../doc/v1/reports/p2-2026-10-27.md)。
