# Persistence

状态：已有 SQLite 基础、持久查询、定义目录/节点会话、校验与初始 Driver 分配，以及初始 frame 和无 Action complete 所需的条件提交。

职责依据：[DESIGN D01](../../../doc/v1/DESIGN.md#D01)。现有实现为 SQLite 持久基础。

## 职责

- 提供迁移、约束、条件写、协调代次 fencing 和短时同步事务。
- 按语义 request 核对提交证据，保存运行事实与检查点。
- 为查询、去重、恢复与历史关联提供存储依据。

## 内部边界

- typed JSON 在 BEGIN 前校验编码；受限 DML 在锁内只做同步 run/行数检查。
- 默认直接打开 SQLiteStore 即认领代次，兼容 P0；`readOnly` 观察不迁移/接管，可信附加连接仅属同一协调者。
- `deferAuthority` 仅先建库/迁移；宿主监听 ready 后单次 `claimAuthority()` 激活，未激活或已失去协调权连接的 `assertAuthority()` 拒绝 RPC 接入。observer 的内部 query 不走此门禁。
- 配置/监听失败不认领；deferred 打开仍可能迁移写库，升级须停旧 binary。claim 可能已提交却确认丢失，此时返回 uncertain 并核对持久代次，不回退旧代次。
- unknown 冻结写；事务仍 active 时不读回执。Engine 已有恢复流程：停止旧提交路径、重开连接、以新代次隔离，并按原回执与前后态证据核对。全库 `data_version` 未变化仍足以证明原 Core 提交没有落地；领取、心跳或其他 Run 的提交使它变化时，只有原操作没有回执，且该操作相关的 Run、Frame 与租约仍与提交前一致，才可以同样裁定。缺少见证、相关行不符或证据冲突继续隔离，不把未知提交改报为拒绝，也不表示所有 unknown 都能自动恢复。见 [T16 结项](../../../doc/v1/reports/t16-close-2026-10-29.md)。
- 由 Engine 组合权威运行用例，本模块不自行调度或决定业务终态。
- 存储接口、数据库连接及内部记录不从根公共入口导出。

## 允许依赖

- 共享 `contract` 的纯契约、JSON 和错误定义。
- Node.js/SQLite 等存储运行依赖；不依赖四个业务模块或 Core。
- 模块互引使用本模块私有入口，不经根公共 `index.ts`。

## 主要任务

- 保持已有 P0 迁移、原子性及真实持久故障测试。
- 支持后续运行用例所需的条件提交、记录和索引。
- 按 [DESIGN D03](../../../doc/v1/DESIGN.md#D03) 和 [D09](../../../doc/v1/DESIGN.md#D09) 核对原证据，未知提交不误报拒绝。

v5 追加 Action 完整查询快照和默认版本指针表，保留 v1–v4 校验和；旧行不补造业务字段。实施和验收以 [TASKS](../../../doc/v1/TASKS.md) 为准；本阶段不代表业务提交与恢复闭环已经贯通。

v6 追加 definition_catalog、node_sessions、node_definitions 及唯一/不可变约束，保留 v1–v5 校验和。在线会话和已知版本分开保存；旧 incarnation 和已登记 Ref 保留，离线或重启不清目录。T04 复用 prepare_rounds、validation_jobs 与 history 提交回执，不重复建一套 claim/report 回执表。新增表的 JSON 仍只能用 typed binding 写入。

私有批次可提供 `validBefore`：新变更在取得写锁后检查绝对截止，预先采样协调时钟并用内置单调时间保守计入编码/等待时间；锁内不调用宿主时钟或插件。已有确定回执仍先做语义精确比较并回放，不因重投时间更晚被改写。

启动激活与旧 endpoint 门禁的修订证据见 [T03 复审修复记录](../../../doc/v1/reports/t03-review-fixes-2026-10-26.md)。

v7 追加 `submit_preparations`，按主体和请求键关联不可变命令及首次准备轮次，持久记录候选 Ref、默认指针 revision 和请求的显式限制；同一轮次内可更换候选，但不能更换轮次或删除记录。接管时由 Engine 在一个条件批次中组合校验、Run、完整预算、待办和回执。v8 追加 submit 队列复合索引，供有界键集扫描使用；历史迁移不变。
`CommitBatch.absent` 仅支持检查指定版本指针或定义目录条目不存在；条件在写锁内与其余写入共同判定，既有回执重放不重新检查。调用方须将相关业务条件包含在语义请求中。
`CommitBatch.events` 将 Run 等领域历史与对应操作证据共同写入；回放既有操作不重复追加。写入或事件失败整体回滚，事件语义由用例纳入语义请求。

v9 追加 Run 的 Core 快照、持久 Driver 作业及有界扫描索引，v10 追加 Run 待办部分索引；已发布迁移不变。Engine 将初始 frame、计数、Core start 和操作证据放在同一条件批次；完成时将 frame 消费、Core complete、Run 结果及历史共同提交。候选和输出校验沿用持久 frame_candidates、prepare_rounds 和 validation_jobs。活动 Core 快照冷恢复的证据与限制见 [T16 结项](../../../doc/v1/reports/t16-close-2026-10-29.md)。

v11–v16 追加业务资格、准备、Action 报告、等待赢家和取消屏障。事实集合及有效取消在权威写锁内检查；取消接管或完成同时登记适用清理工作。控制操作先持久登记意图，无法确认时隔离而不伪造终态；活动 Core 的崩溃接管仍受证据约束。
