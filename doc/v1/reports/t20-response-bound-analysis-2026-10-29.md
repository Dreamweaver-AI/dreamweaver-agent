# T20 响应容量分析与待处理报告重启证据

日期：2026-10-29（Asia/Shanghai）。本记录描述部分修复和仍未证明的上界；不将 T20 标记为完成。

## 旧库中待处理的合法报告

协调端启动时除了扫描既有公开记录，还逐条扫描尚未生成观察的执行/核对报告，将报告与原 Action、主体组合，构造单项 ActionView、动作分页和观察历史的响应投影。报告处理使用同一个投影测量函数。若取消屏障已生效而 Action 尚未清理，扫描另行构造可能的取消终态与未知效果阻塞。扫描在旧协调端 fencing 前后各执行一次；第二次的上界超过初次值时启动失败，不发布不足的预算。查询主体和 requestID 可能不同于原主体和 SDK UUID，扫描对查询身份另预留完整 `maxPayloadBytes`。

[定向测试](t20-evidence-2026-10-29/pending-report-restart-green.txt)使用真实 SDK、HTTP、SQLite 和独立效果库：旧配置 `maxResponseBytes=8000`、`maxValueBytes=4096`，先提交完整 2012 字节报告，再提交 3000 字节 UTF-8 取消原因；通过 SQLite 触发器分别固定在取消清理前和后，重启时配置降至 `1024/128`。两种顺序均读取相同 reportID/observationID、Attempt、完整报告、metrics 和原取消原因，独立效果和请求均仅一次。清理前的测试覆盖了仅存在有效祖先屏障的状态。

这不证明任意待处理报告的后续增长都有空间：如果启动时尚无取消，随后仍可能接收一个新的原因；另外人工 pending 命令及其后续观察也需独立核算。既有扫描及本次投影不是整个域的响应上界证明。已被旧实现替换成诊断且仅保留摘要的报告，原内容和 metrics 不能从摘要恢复；不能把本次重启测试描述成修复了此前已丢失的内容。

启动扫描也按单条作业读取待领取的 `validation_jobs.payload_json`，构造带原 jobID、roundID 和完整 payload 的 ValidationAssignment 响应，并为同一 claim 请求中的节点、incarnation、主体和 requestID 预留一个 `P`。[重启红测](t20-evidence-2026-10-29/pending-validation-restart-red.txt)中，原输入为 4002 字节，已持久的验证 payload 为 8303 字节；降限重启后仍公布旧预算 8000，领取作业已提交但响应超限且 disposition 为 uncertain。[修复后测试](t20-evidence-2026-10-29/pending-validation-restart-green.txt)核对原 requestKey、原 job、完整验证输入及唯一 Run。该负例中的作业本体已经大于旧发布预算，证明的是已接管但尚不可领取的准备不能因重启而遗失，不证明原来成功领取后仅由降额造成失败。扫描还构造 Driver、finalize、start、wake 的领取投影，但各类型仍缺少独立的极限旧库对照。

扫描也构造仍在执行的旧 Capacity Action 的领取响应。[重启测试](t20-evidence-2026-10-29/action-assignment-restart-green.txt)中，首次执行使用 4000 字节 input、1000 字节 config、2000 字节 checkpoint，已产生一次独立效果；重启降低限制，并由 10005 字节 nodeID 的新节点恢复同一 Action。原 Attempt 留存，新 Attempt 仅 reconcile 并获取原效果，未再次 execute。[隔离变异负对照](t20-evidence-2026-10-29/action-assignment-restart-mutation-red.txt)只删除 Action assignment 扫描、在隔离副本重新构建 SDK；领取响应超过原 24000 字节预算并返回 uncertain，测试按预期失败。

## 公开单项来源与仍需证明的关系

记 `P=maxPayloadBytes`、`V=maxValueBytes`、`F=maxFrameBytes`。请求体受原始 UTF-8 字节约束，规范化 JSON 不得简单按原始大小计算：数值的 binary64 规范化可能增长。保守分析可将单份请求的规范化结果记为 `N=24P`，但仍需完整验证数值、字符串和嵌套编码规则；其整数运算及运行时资源上限也需要检查。实际 Node 实验中，`-1.2345678901234567e-6` 的规范化形式有 25 字节，不能声称每个数字最多 24 字节；增长的数字 token 至少有两个字节，单字符数字不会增长，仍需证明所有有限 binary64 的输出长度上界。`ActionView` 的原请求、改写后请求、固定版本和选定策略可能来自不同请求；Checkpoint 有单值上限。执行或人工的完整合法 Report 不超过 `V`，观察中完整 `reported` 和拆出的 result/evidence/measurements 合计存在两份报告内容，权威 outcome 可能再复制 result。remote 观察则可以将子 Run 的 outcome 放入 result 和 reported，父 Action 若接纳可再复制为 outcome；已固定的取消原因须另算。失败的 Driver outcome 不一定受成功值的 `V` 检查，必须按其实际受限来源计数。

`RunView` 需覆盖固定 agent、input/config、continuation、wait keys、outcome、取消和 blocked；`CommandView` 可能内嵌完整 RunView、ActionView 或 VersionPointer，还要包含 requestKey。单条 HistoryRecord 包括事件数据和顶层身份，attemptID 可从事件内容再次复制到顶层。事件至少包括 Run 接管、frame、决策、等待、取消和结果；Action 接管、Attempt、Checkpoint、观察、结果、blocked、冲突及管理操作；版本历史包含 pointer、证据与操作者。校验 assignment 可同时包含 decision、original、prepared、policies、config、报告、主体与节点身份，Driver/finalize assignment 还可能包含 `F`。operator 的内部 reportID 将主体和 requestKey 先组成 JSON 字符串，再嵌入外层 JSON，需要计算二次转义。

聚合 `wait.resolved` 可能收集来自不同请求的许多事实，不能当作单个 `N`；要依靠可还原的有序分条获得实用单项界。普通查询的 requestID 和 binding 位于同一个受 `P` 约束的请求体中，不能把查询身份固定为 owner 和 UUID。`session.getInfo` 的初始请求 binding 为 null，认证主体来自动态配置，响应中的 binding 与 result 都包含主体，不能由 `P` 单独限定。

以上是来源清单和计算前提，不是完整系数证明。仍须逐项覆盖所有写入、完整 JSON 固定开销、此前更大限制下的旧快照与未完成工作、并发身份替换、最大安全整数及实际客户端/服务端内存边界。尤其不能将只覆盖下面测试的固定常数当成通用证明。

有效响应预算若超过当前 Node 的 `buffer.constants.MAX_STRING_LENGTH`，启动在取得协调权之前以 `INVALID_ARGUMENT` 拒绝；见 `t20-response-runtime-ceiling.test.ts`。这只是 JavaScript 字符串硬上限检查，并非内存分配或全局并发资源保证；宿主的可用内存及序列化副本成本仍须明确。

## 保留的红测

- [合法报告误诊断](t20-evidence-2026-10-29/legal-report-observation-red.txt)：新域公布 2500 字节响应预算，1112 字节的合法报告未超过 5000 字节的 `maxValueBytes`，却在 intake 被替换为 `RESULT_CONTRACT_VIOLATION`，原 evidence 和 metrics 未保留。测试关联独立效果和原 Attempt。
- [等待历史查询身份](t20-evidence-2026-10-29/wait-query-identity-red.txt)：八个事实与八次独立效果已持久；合并事件数据 6486 字节，在响应预算 8000 下，2806 字节管理员主体和 3236 字节 requestID 分别使单条历史查询失败。产生事件时只按 owner 和 UUID 计量，使其能占满预算；之后再附加合法较长身份，不可能仅靠提高同一个有限预算解决。
- [动态主体握手](t20-evidence-2026-10-29/dynamic-principal-red.txt)：运行中的认证配置接受新增 12004 字节主体，远小于 1048576 字节的请求体限制；域此前公布响应预算 8000，新主体握手返回 `TRANSPORT_UNCERTAIN`。需要明确主体相关的容量协商及客户端可信资源边界。

祖先取消、取消后的合法迟到观察和自定义大握手仍以原测试和阶段记录为准；本记录不将其视为通过。

## 固定输入限制不能推出决策与公开 View 的有限上界

[隔离模型](../../../harness/scripts/verify-t20-unbounded-decision.mjs)固定 `P=1024`、`V=64`、`F=1024`、`maxActions=1`，使用实际契约校验器检查短 submit 和初始 frame，再分别增长 Action key、continuation.entry 和目标 Ref.id。以 1,000,000 字节的 key 为例，决策为 2,000,193 字节、完整 ActionView 响应为 2,000,712 字节；同样大小的 entry 产生 1,000,653 字节 RunView 响应。[完整输出](t20-evidence-2026-10-29/unbounded-decision-model.txt)包含 1000、10000、100000、1000000 字节四组测量。

这只是 schema 校验与序列化模型：**没有验证当前运行时接管**。现有内部请求上限可先拒绝大决策；目标 Ref 的实际登记和权限也必须成立，旧库中可能保留在较大限制下登记的定义。CONTRACT §2.2 的 V 约束输入、配置、continuation.state 等，F 约束 AdvanceInput，P 约束公开 RPC；但这些条款没有给本地 Driver 产生的 key、entry 或 Ref 字符串规定独立长度。内部传输分块只能解决完整决策的传递，不能使固定响应上限下要求完整返回的 ActionView 或 RunView 自然有界；要证明全域有限上限，需要对这些来源补充可执行约束，或改变公开表示及其协议语义。

## 真实 v24 数据库的报告迁移验证

[隔离脚本](../../../harness/scripts/verify-t20-v24-compat.mjs)从实现提交 `7ce2a38` 提取源码、单独构建 v24 协调端，使用当前 SDK 经 HTTP 驱动并核验数据库 `user_version=24` 且 Attempt 无报告限制列；随后关闭旧协调端，用当前协调端迁移至 v25，并将 `maxValueBytes` 从 5000 降为 128。两个场景[均通过](t20-evidence-2026-10-29/v24-real-migration.txt)：

- 旧协调端已经接收完整报告但处理被数据库屏障扣住：迁移后保留原 reportID、Attempt、完整报告和一条 measurement；原报文重投不新增报告。
- 旧协调端尚未接收报告：协调端迁移后，伪造原 grant epoch 的回报返回 FORBIDDEN 且不产生报告；原报文到达后保持原 Action/Attempt 和完整内容，因历史 V 不可证明而进入 deferred，公开历史包含 `action.report_limit_unknown`；同内容重投不新增报告。

两种场景的独立 SQLite 效果库均记录同一原 Attempt 的一次效果。该证据覆盖同机 SDK/HTTP 和真实旧 schema 迁移，不证明跨主机故障或旧版 SDK 二进制与新协调端混部。对于原 V 未知的 deferred 报告，目前没有公开读取原报告全文及解除隔离的正式恢复入口；不能据此宣称旧报告兼容已经闭环。
