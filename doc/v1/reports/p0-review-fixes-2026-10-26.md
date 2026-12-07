# Harness v1 P0 复审修复记录

日期：2026-10-26。实现提交：`2aab9dd43473ceddd6d6eea0d9911aae1a3a50ab`，分支：`feat/harness-v1-p0-t01-t02-20261026`。基线为 CONTRACT v0.4、DESIGN 与 TASKS。本记录补充并更正[原 P0 报告](p0-2026-10-26.md)，不把原型或历史双机成绩计作正式运行时验收。

## 修复与独立判据

| 问题 | 实际修复 | 本次验证 |
| --- | --- | --- |
| F1 未分配校验作业无法结束 | 追加 v3 迁移，重建 validation_jobs，允许无 assignment 的 pending → superseded；保留原 v1/v2 校验和 | 从真实 v2 文件升级，保留已分配作业；旧 pending 结束与替代作业创建同事务；缺少分配字段仍不能进入 assigned |
| F2 两协调者缺少隔离 | v4 添加 coordinator_epoch；新协调连接认领新代次，每批提交先检查当前代次，包括空批次和旧回执重放 | 同进程旧写、旧重放均被拒绝；真实子进程接管 epoch 1→2 后旧连接不能提交；只读连接不抢占；另保留同一 authority 下两个进程的 revision/epoch CAS 竞争，恰好一份提交证据 |
| F3 提交身份绑定物理 SQL 且重复存储 | 身份为 SHA-256(canonical{kind,subjectID,request})，并精确比较 kind、subjectID、canonical request；history 不再保存 writes | 512KB 快照写入的 history.request_json 仅保存短语义请求；重新生成 SQL 行 ID、时间和回执候选仍返回首次证据，不执行新写；语义请求、kind 或 subject 改变则拒绝；v2 旧回执升级后仍可查询及重放 |
| F4 写锁内解析整行 JSON | JSON 列使用 `{json: value}`，在 BEGIN 前复制/校验/编码；私有受限 DML 禁止 JSON 字面量、函数、拼接和拷列；用 run().changes，回执出锁解码 | 在 BEGIN/COMMIT 屏障间禁止 JSON.parse/stringify，512KB 写入、续期式标量更新及大回执重放均通过；绕过语法被拒绝且无写入 |
| F5 公开面超出契约 | 根入口仅保留契约类型和 HarnessError，工具与校验器留在 contract 私有入口 | 运行时导出集合只有 HarnessError；独立消费者编译，同时断言私有 helpers 不可从包名导入 |
| F6 外部独立证据漏记/写者不明 | 文件资源用独立 SQLite 写锁串行分配版本，rename 前 fsync 意图，恢复按真实 writeID/内容裁定 applied 或 not_applied；HTTP 分别保存 reportedWriter 与 observedProviderPID | 真进程在意图后、效果后证据前强杀；前者不计成功，后者恢复补证；恢复后再崩溃不丢前次证据；双进程版本为 [1,2] 且 PID 不同；未知旧文件拒绝覆盖；HTTP 重投保留各自 writer 声明且效果仅一份 |
| 回滚失败时读出未提交回执 | 连接仍在未决事务时拒绝 getCommit、query 和 domainID 权威读取 | COMMIT 与 ROLLBACK 同时失败后旧连接全部拒读；独立只读连接看不到脏回执；关闭重开后原事务无结果 |
| 错误及响应组合不一致 | TRANSPORT_UNCERTAIN 默认 uncertain；校验 Run 完成状态/结果/时间一致性，applied Command 按 operation 校验原返回形状 | malformed Run、空 applied submit 及操作结果错配拒绝；六种管理命令有效回执均通过 |
| 数值溢出边界 | 拒绝超安全整数 SQL 字面量和增量；整数列增减附带范围条件，耗尽时 CAS 失败 | MAX_SAFE_INTEGER 的 epoch/revision 再加一不写入、不生成回执；仍能读取原值并安全减一 |

非阻塞项同步处理：recheck reason 使用非空自由文本规则，保留首尾空白；false/0 不作为非空依据；启动不再执行全库 foreign_key_check；typecheck 自带 build，避免消费者读取旧 dist。旧 rollback oracle 测试已改名，不计作 V07/V14 的实现 mutation 验收。

## 实际执行

在独立 `package/` 目录执行 `npm run check`，包含构建、正式源码/测试类型检查、构建后消费者类型检查、Harness 测试和原 Core 回归。结果：

| 范围 | 通过 / 总数 |
| --- | --- |
| 架构及公开边界 | 23 / 23 |
| SQLite 持久层 | 22 / 22 |
| 协调端真实进程崩溃、CAS 与接管 | 4 / 4 |
| 独立效果、文件恢复、并发与控制夹具 | 9 / 9 |
| Harness 合计 | 58 / 58 |
| Core 回归 | 76 / 76 |

全部 0 失败、0 跳过。环境为 Windows x64、Node.js 24.17.0、SQLite 3.53.0。详见[完整检查输出](p0-review-fixes-2026-10-26-check.txt)，包含真实 PID、原 operationID、roundID、deadlineAt 与独立效果记录。

源码现在按五模块映射，公共契约集中于 `harness/src/contract/`，Core 仍在原目录。只有 Persistence 已有正式 P0 内部运行代码；其余四个模块的 README 是后续实施边界，不能作为运行实现。架构测试检查依赖矩阵、私有入口及 Core 接缝，但不是任意动态代码的沙箱。

## 使用限制与后续任务

默认 new SQLiteStore 是协调权接管，会使旧实例后续提交失败；普通观察必须使用 readOnly。同 coordinatorEpoch 的附加连接仅供同一协调者的可信内部连接及竞争夹具，不能发给执行节点。迁移旧版本前应停止旧协调二进制；没有 fencing 检查的旧代码不能与新 schema 混跑。v4 语义回执转换是一次性启动工作，会遍历旧 history；正常重启不再转换已有记录或扫描全库外键。

Persistence 不替调用用例判断语义 request 是否完整。T05 起需集中构建主体、期望 revision、实际提交含义及必要结果/证据，不能用空壳 request 把不同操作绑在同一 operationID 上。typed JSON 和受限 SQL 是私有接缝，新增 SQL 形状需要扩展校验及测试。

unknown 后的 Engine 停派发、封存旧 Core 句柄、关闭问题连接、重开新代次、按旧 operationID 核对和恢复仍归 T16；本次只验证底层屏障。租约窄表、完整准备调度、真实 Run/Action 业务提交、认证与远程 SDK 仍按后续任务实施。

本次是真实事务/进程终止验收；进程终止不等于断电，不能证明掉电时 OS 缓存或设备刷盘行为。没有新增正式双机、备份恢复、掉电或无停机高可用验收，也没有将 V01–V40 的整行全部关闭。文件证据只覆盖通过该夹具协调的写入，无法为任意非协作外部修改补造历史。
