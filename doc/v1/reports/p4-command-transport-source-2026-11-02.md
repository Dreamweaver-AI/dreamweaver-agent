# P4：持久命令、普通报告与节点请求来源

本报告记录本轮命令与传输子任务，所有改动限于 `package/`。保留原有未提交改动，未提交、推送或开启生产 v4。完整 P4 出口判定和最终类型检查以本轮总报告为准；本文不沿用历史测试成绩作为当前验收。

## 有限路径矩阵

| 字段/入口 | 权威来源 | 写入位置 | 读取/查询 | 取消与恢复 | 重投身份 | 旧记录兼容 | 本轮结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `resolveAction.settle` 的 result/evidence/measurements | 原主体、requestKey、Action 绑定的已提交命令来源 | 大请求分块；登记命令、准备、来源发布同事务 | 校验作业、观察、Action、Fact、命令回执和历史还原原值 | apply 复查权限/revision/取消；取消后保留观察；重开仍读原来源 | 完整 canonical 字节比较；同键异内容拒绝 | 旧内联请求/回执继续读取 | 已实现并定向验证 |
| `resolveAction.legacy_report` 的原结果与报告 | 原 Action/Attempt/phase 的不可变报告及接纳回执，另保留管理员原请求 | 新观察、结果、Fact、回执、历史引用原报告 | 按原 reportDigest、身份及原提交证明读取；摘要不单独授权 | 保留受控旧限额处理规则；不 execute/reconcile；重开读取 | 原命令与原报告双重身份；不同内容拒绝 | 旧内联报告和新引用报告双读 | `legacy-referenced` 定向通过 |
| resume/adopt 的独立 evidence | 原主体、目标、操作和原提交 operationID 绑定的命令来源 | 与原命令发布同事务；历史/版本投影复用 | 同一来源解码；控制元数据不作为业务 evidence 返回 | 每块检查 epoch；调用用例负责重新授权和 revision 条件 | 原键完整语义核对 | 旧内联继续可读 | 提供共用来源 API，由根任务接线及验收 |
| 普通生产 `reportAction` 大报告 | 原 Action/Attempt/phase、固定定义授权与 `action.report_received` 回执 | 复用 ValueStore 暂存；来源发布、报告、处理状态和回执同事务 | 复用既有 report/output-validation/observation/result/projection 读者 | 每块复查 worker、协调权、原 Attempt 来源和业务授权；失去业务资格仅允许原来源观察；重开读取原来源 | 已发布源精确比较完整字节；并发暂存仅采用赢家；小报告保留原内联 | 旧内联大报告验证原回执并逐块比较，不生成新指纹 | 无 spool、v4 关闭的生产路径 HTTP 通过 |
| 同 frame Driver 报告、checkpoint/validation 节点请求 | SDK 校验后的不可变原生请求；协调端仍核验原作业/租约/提交身份 | 现有 `/v2/node-request-fragment`、原 1 MiB 帧与临时目录 | canonical 分块发送；Disk 逐块解码并核对原字节 | 每次异步读取后核对协调权/认证；完整请求交原处理器复查资格；暂存不证明业务提交 | 保留原 requestID、上传身份和完整字节；支持原帧重放 | 旧 v2 bytes 读取保留；新 canonical 标识须匹配本轮私有能力 | 新有限 HTTP 与编码阈值用例通过 |

## 机制与资源边界

`persistence/command-value.ts` 提供命令投影及共用 `stageEpochValue`。schema v54 的 `command_value_staging` 是协调 epoch 所有的未发布值登记，现供命令和普通报告共用，不另造上传协议，也未再次修改该迁移 SQL。active 同 epoch 暂存不能按时间回收；明确 abandoned 或旧 epoch 且未发布的值才可回收。发布同事务删除对应登记。COMMIT 未知时不将暂存标为可丢弃，交原存储恢复流程裁定；已发布来源保留。

普通报告大于 16 KiB 时进入既有 `recordReportValue`。报告归属仍由 `reportValueOwner(domain, action, attempt, phase)` 和原报告回执证明；临时摘要不是授权。已发布来源的重投完整比对 canonical 字节。原未提交的同身份并发允许产生不同暂存 ID，但仅赢家发布；败者验证赢家内容后回放并弃置自己未采用的暂存。超限报告继续使用原有限诊断、禁止重 execute 和安全退休机制。`{stored:true}` 表示原报告身份已持久处理，不能解释为外部效果成功。

命令投影先移除大值槽位再复制小模板；pending 轮询不再每轮物化完整请求。同一调用只完整核对一次原请求。人工结果产生 Fact 后由既有 `run.resolveWait` 生成等待见证和历史，避免该用例再次拼装完整 wake。

普通节点大请求此前仍先 `canonicalJson(request)`，Disk 完成后又 `readFile`、UTF-8 全文解码和 `parseJson`。现 canonical sender 使用既有 canonical chunks，适配原 v2 帧；接收端逐 64 KiB 解码、摘要核验及原字节与 canonical 重编码比对。稳定上传缓存最多八项，准备也有八个槽位；保留现有 1 GiB 逻辑暂存配额。准备时间计入原 timeout，Abort/关闭可停止准备。`nodeDataLimit` 是内部传输估计，按安全整数饱和；不再把整包编码能力与单字符串上限混为一谈。

公开 `Json`、Agent/Capacity 原生值语义和公开 RPC 形状不变。完整原生对象仍需物化；单个字符串仍受宿主字符串能力限制。部分兼容、控制和启动证据读者仍为同步实现；本文不证明任意对象规模、慢盘或持续竞争下的续租/取消延迟上界。逻辑配额不等于物理内存或磁盘硬保证。新私有来源及 canonical 节点语义要求使用本轮统一能力标识的节点；不承诺旧节点混部。

## 本轮实际执行的有限验证

- [operator service](p4-close-operator-service-2026-11-02.txt)：14/14，包含原有 13 项和大值来源用例。
- [新增受影响来源/故障用例](p4-close-operator-source-2026-11-02.txt)：3/3，20 KB result + 18 KB evidence、32 KiB 单 JSON 编码阈值，以及发布前失败、登记响应丢失。后两项是在同进程服务边界注入，不能冒充真实 SQLite COMMIT 未知或进程崩溃。
- [operator HTTP](p4-close-operator-http-2026-11-02.txt)：2/2，人工结算、取消后补充观察，各含完整回执/历史读取、服务关闭重开和原键重投；execute 回调计数为 1。
- [旧限额报告](p4-close-operator-legacy-2026-11-02.txt)：1/1，原限制 5000、重开降为 128 后通过受控 legacy_report 处理，原 execute 次数为 1。中间定位并修复了查询控制元数据 evidence 形状与启动前来源读取问题；旧的原始存储格式断言改为经来源读者比较完整语义。
- [canonical node](p4-close-canonical-node-2026-11-02.txt)：3/3。40 KB 组合数据配合 32 KiB 编码阈值；撤权后恢复同暂存；非 canonical 字节拒绝；真实 HTTP 使用测试专用 8 KiB 表示阈值贯通 20 KB 根输入、20 KB continuation 和 20 KB checkpoint，execute 1 次、Driver 2 帧。
- [普通生产报告](p4-close-production-report-2026-11-02.txt)：1/1。无 spool、无 testOnly/v4，70 KB 成功值，持久化单 JSON 编码阈值 32 KiB。代理丢一次已提交报告响应，真实重投至少两次，仅一个报告来源、一个 execute 回调。服务重开将 `maxValueBytes` 降为 128，核对新公布限制，并验证原历史结果、依据及公开历史仍完整可读。

这些是同机注入、HTTP、回调计数及服务重开证据，不是独立提供方效果、双主机分区、强杀、断电或长时间压力验收。没有运行全量 check、压力矩阵或 P5 工作。
