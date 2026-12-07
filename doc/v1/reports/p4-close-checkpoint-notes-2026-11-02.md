# P4 检查点收尾：实现与有限验证

本记录只覆盖本轮检查点子路径；P4/T17/T20 整体出口以本轮总报告逐项判断。工作区已有修改均保留，未提交或推送。

## 机制

| 入口 | 权威来源/发布 | 读取与重投 | 取消、恢复及旧记录 |
| --- | --- | --- | --- |
| `saveCheckpoint` / `action.checkpoint.value` | 超过 16 KiB 的新值复用 `ValueStore` 分块暂存；`action.checkpoint` 同一短事务发布来源、递增 checkpoint/Action revision、保存操作回执及 `checkpoint.committed` 历史 | `attemptID + operationID` 固定保存身份；重投比较完整规范 JSON 字节，不以摘要代替内容比较；同身份不同内容拒绝 | 新保存复核业务租约、代次、Action/Run 取消、作业状态及 revision；原提交查询不恢复旧执行资格；旧内联双读 |
| Action 快照、领取回执、公开 Action/历史 | 保存已发布原来源的 `checkpoint-value-v1` 描述；引用核对原 Action、不可变 Attempt、原 grant、原操作回执和 publication | Capacity、`getAction`、历史及接管 Attempt 取得完整原生 checkpoint；新领取按块检查租约/取消 | 取消后仍可观察已保存值；服务重开保留原来源；丢确认不创建新保存身份或重新 execute |
| 管理命令回执 | recheck 使用紧凑 Action 快照；resolve 使用已有命令投影并复用 checkpoint 来源 | `readActionCommandReceipt` 还原被冻结的 revision、原观察及原本为空的 outcome，不把后来结算写回原回执 | 授权先绑定原命令目标；旧内联回执继续读取 |

schema v53 的 `checkpoint_value_staging` 登记原协调代次；失败且确定未采用的暂存标为 abandoned，旧协调代次的未发布暂存可回收。COMMIT 未知时保留由存储恢复裁定；已发布、仍可能合法发布的来源不按时间回收。schema v55 对已有领取守卫补充 checkpoint-only 引用。没有修改既有迁移校验和。

大值编码和逐块写入在短发布事务之外进行，阶段之间复查资格。编码阈值只改变内部表示，不降低公开限额。查询与领取使用分块解码；重复响应片段先完整核验一次，之后对同一服务器保留的 request/result 对象继续核验主体、租约及不可变提交证明，避免每片重新构建整个 checkpoint。启动容量核算把来源长度计回完整值，不把引用描述误算为公开值。

## 实际运行的定向检查

以下记录均为本轮当前工作区上的执行；不是之前报告成绩的沿用。没有运行 `npm run check`、压力矩阵、双机或断电验收。

1. `t09-action-service.test.ts` 中旧 checkpoint/取消模式定向运行：5/5 通过，覆盖原操作丢确认、降低接纳限额后原回执重投、revision 竞争及 Run/Action 取消门禁。
2. 新检查点定向用例：3/3 通过。使用 70 KB 值和 64 KiB 单项完整 JSON 编码测试阈值；覆盖 SQLite COMMIT 成功后丢确认、COMMIT 前失败并重开协调权、取消发生于暂存封存阶段、原值查询/重开、不同内容拒绝、未发布来源回收。阈值没有改变公开业务限额。
3. 新同身份并发用例：1/1 通过，两次交付只保存原 revision，输家暂存可回收，保留一个已发布来源及一条检查点历史。原始日志见 [并发检查点](p4-close-checkpoint-concurrent-2026-11-02.txt)。
4. `t09-checkpoint.test.ts`：4 项现有 HTTP/SDK 用例中，首次执行 3 通过、1 因读取撞上正常 Action 结算而返回 `STATE_CONFLICT`；测试等待已结算后，仅重跑该失败项，通过。大值分支覆盖 CHECKPOINT_BUSY、丢响应原操作查回、完整公开查询与历史、取消后查询、协调服务关闭重开；小值分支继续覆盖空查询后原请求重投及非法值释放本地门闩。
5. `t09-reconcile.test.ts` 的增强用例：1/1 通过。原执行先产生独立提供方效果并保存 70 KB checkpoint；租约接管后的新 Attempt 收到完整原值，领取回执小于 4 KiB。execute=1、提供方独立请求=1、效果=1。原始日志见 [检查点接管恢复](p4-close-checkpoint-recovery-2026-11-02.txt)。

合计 14 个不同定向用例；第 4 项的修复后单项重跑不重复计数。开发中还遇到并行编辑导致的 `literal is not defined` 及 dist 私有协议版本落后，分别待相关改动修正/统一构建后继续，没有把它们算作检查点断言通过。

这里的“重开”指同机协调服务或 SQLite 连接关闭重开；接管使用可控时钟，提供方独立 SQLite 记录验证该场景的实际请求和效果。没有据此声明强杀、断电、双主机隔离或任意外部工具恰好一次。原生 JSON 构建、兼容同步读取和首次完整身份核对仍受 JavaScript 对象/字符串及部署资源能力限制；逻辑字节配额不等于实际内存/磁盘硬保证。
