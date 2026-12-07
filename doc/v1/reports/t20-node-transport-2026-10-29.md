# T20 私有节点数据传输：局部修复与剩余限制

2026-10-29，Windows x64，Node.js 24.17.0。本记录是局部验证，不作为 T20 或 P4 完成证据。

旧实现在公开请求和私有节点请求之间共用 `maxPayloadBytes`。当 `P=4096`、`V=5000` 时，合法完整 Report 加上节点身份等封装后可能超过 P；旧实现把确定的传输大小拒绝转换为 `RESULT_CONTRACT_VIOLATION`。旧 [定向输出](t20-evidence-2026-10-29/focused-tests.txt)记录了当时被误认作诊断的 Report、原 Run/Action/Attempt 和一次独立效果；它是错误行为的证据，不是合法 Report 可传输的验收。新回归在修复前以 4490 字节合法 Report 得到空 outcome，未得到预期结果。

本次为私有节点数据方法使用独立有限传输预算 `N = 4P + V + 4R + 4096`，其中 P、V 和 R 是该连接公布的请求、单值与响应预算。正常的节点身份来自先前不超过 P 的登记和已接收、受 R 约束的 ActionAssignment；Action 报告与 Checkpoint 请求复制其身份、资格和绑定，再分别增加至多 V 字节的值。倍数为身份重复预留保守空间，固定部分覆盖字段名、SDK UUID、协议和安全整数；该推导仅针对同一协商会话内已接收的 assignment 及合法 Report/Checkpoint，不构成所有 Node 方法、历史记录或任意 Driver 输出的容量证明。SDK 和协调端使用同一计算，公开请求与非数据节点方法仍按 P 拒绝。校验输出的 `verifyValidation` 和 `report` 可回传已接收的 assignment。真正超过 V 的报告仍按原 Attempt 保留有限诊断；传输拒绝不再被改写成业务报告违反契约。

预算计算在服务启动和 SDK 握手完成前检查安全整数和 Node `buffer.constants.MAX_STRING_LENGTH`；这不是可用内存证明。服务器仍需缓冲并解析完整私有请求，对已认证节点的非数据方法也会先按 N 读取、解析，再执行 P 门禁；因此其峰值内存高于先前的 P。处理大请求有 JSON 字符串、副本和解析对象的额外开销，也没有跨连接全局内存上限。

[真实 SDK/HTTP/SQLite 回归](../../../harness/test/t20-legal-report-transport.test.ts)中，4490 字节 Report 和约 4212 字节 Checkpoint 均超过 P、未超过 V，原报告、观测、指标、原 Action/Attempt 和独立效果均保留，执行一次。公开超 P 与非数据节点登记超 P 均 HTTP 413；受控私有接缝在 N=13312 时接受恰好 13312 字节并在 13313 字节拒绝，前者只用于验证传输边界，不替代实际业务处理证据。相关节点、报告、迟到观察和授权回归 12/12 通过，`npm run typecheck` 通过。原诊断测试改成真正超过 V 的输入，保留其报告摘要、原 Attempt 和不重执行断言，定向 1/1 通过。

尚未闭合：Driver decision 和 rewrite 多项结果没有已证明的总字节界，不能从 P、V、R 的固定倍数推出；私有有界传输仍可能在发送前拒绝这类完整结论，本修改不声称这些合法决策均可传输。协调端重启并降低限制时，旧 Session 的预算、已颁发的旧 assignment 和旧数据库中的身份及在途报告需要单独的兼容证明。采用私有分段或流式协议可能解决总量问题，但须先定义原身份、内容完整性、接收限额、原子组装、幂等重投、故障回收、节点凭证及旧节点兼容；目前未实现，不能把分段看作现有保证。

## Attempt 报告限制与跨协调端重启

真实 SDK/HTTP 代理和 SQLite 的故障屏障测试曾复现：原 Attempt 在 V=5000 时已执行并形成 3741 字节报告，代理在提交前持有该报告；协调端重启为 V=128 后接收时，旧代码把原报告改成 `RESULT_CONTRACT_VIOLATION`，独立提供方只记录原 Attempt 一次执行。v25 为新 Attempt 在领取事务中固定 `report_value_limit`，将其放入当前 SDK 的私有 ActionAssignment；节点使用该值检查完整报告，协调端以持久的原 Attempt 值核验，不信任报告自报。重启后的同一测试保留原报告、原身份、独立效果、迟到 observation 及 measurements。测试证据见 [v25 定向日志](t20-evidence-2026-10-29/node-budget-attempt-v25-green.txt)。

在旧 Session 持续连接而新协调端提高限制时，成功的节点 `claim` 响应附带私有请求和响应预算头。SDK 在读取响应前验证响应预算数值；完整响应经 requestID、绑定和协议校验后，才允许这两个私有预算单调增长，公开 Session 的 P/R 不改变。旧服务无头保持原预算；只带一个头、非法数值和绑定不匹配均返回 `TRANSPORT_UNCERTAIN`，且不会提升发送预算。代理必须转发这两个头；头同首次握手预算一样信任连接的协调端，不提供针对恶意端点的本地固定内存预算。测试中旧私有响应预算为 1024 字节，跨重启新 assignment 响应为 2632 字节，新报告请求为 26619 字节，均由原 worker Session 成功传输并保持独立效果一次。

v24 或更早建立的 Attempt 没有可信原 V，迁移后该列为 null。现有隔离测试在独立临时数据库中模拟该状态：原报告完整存入 `action_reports`，`report_processing` 置为 `deferred`，授权 Action 历史可查 `action.report_limit_unknown` 及原 Action/Attempt/Report 身份，未产生权威观察或新 execute。这只验证隔离，不是正式旧库迁移的完整验收。当前没有正式公开接口读取隔离原文，也没有以可信证据恢复 deferred 的受控出口；旧合法报告可查询和恢复的要求仍未满足。

新 ActionAssignment 增加了私有 `reportValueLimit` 字段，当前 SDK 能读取没有该字段的旧回执；旧 SDK 的严格解析器会拒绝含新字段的 assignment。本轮旧版本任务指已登记的 Agent/Capacity Ref，不据此宣称旧 Harness SDK 二进制与新协调端可滚动混部。

`N=4P+V+4R+4096` 是保守总额：其超过 Node 字符串硬上限时会在启动前拒绝，即使某些实际 assignment 和报告远小于上限。特别是 R 接近最大字符串长度四分之一时即可出现该过度保守拒绝；这不是已证明宿主资源不足。精确按方法及具体 assignment 计算、极大请求的实际物化和历史 NULL 值的安全容量仍待设计。此前存在的合法报告投影超响应预算而被诊断、旧 Session 在普通公开响应增额后不自动重新协商等问题也不能由本次私有预算修复推定已解决。

## 版本 2 分块的阶段验证

用户选择版本化分块后，当前 SDK 为公开请求显式协商 v2。超过单次预算的成功响应及可复核的领域错误被编码为带快照身份、偏移、完整字节数和 SHA-256 的独立 binary HTTP 响应；每个响应体不超过原 Session 与当前服务公布响应预算的较小值。SDK 确认全部片段、摘要、协议及原绑定/requestID 后才返回原高层结果。分页的大型单项仍作为完整一项返回，并保留后续游标。协调端保存有界临时内存快照，不重算正在传输的原值；续片重新认证并复查原目标、原 Ref 及快照内全部有关项，不重执行原业务变更。完成或失败时 SDK 尽力释放快照，闲置超时及协调端关闭也会清除；协调端重启丢失临时片段会使整个调用不确定，调用方须按原业务 requestKey 的既有重试规则找回结果。

节点请求通过 claim 响应的版本头协商 v2，较大的私有数据请求按 1 MiB binary 帧传输；服务认证每片并校验完整字节数、顺序、内容摘要及身份，全部接收后才进入原节点请求的资格和原子写入路径。并发重投末片串行执行原同一语义身份，不另造 Attempt、frame 或 operationID。对于大型 `report` 的成功回执，v2 使用原 conclusion 的摘要确认，SDK 验证后重建同一回执；这不为其他未知响应造出值。节点 claim、checkpointAction 和 readCheckpoint 的大型成功响应也可分块；续片复核对应原 assignment、来源和适用权限，readCheckpoint 的只读确认不恢复旧执行资格。

稳定构建后的 [定向日志](t20-evidence-2026-10-29/versioned-fragments-focused.txt)为 36/36，`npm run typecheck` 通过。覆盖实际 SQLite 中超过原 4 MiB R 的 Action 和 HistoryRecord 完整返回及分页、目标/Ref 撤权、领域错误详情、缓存满时已提交变更返回 uncertain、重启与超时、SDK 取消、节点大 Decision 第二片断线及同一身份重投、并发末片、checkpoint 回执丢失及原 operationID 恢复、operator settle 与远端取消。单项数据和身份、提供方独立效果见日志；这些是本机验证，不是双主机或断电验收。

这些验证不证明无限大小或无资源上限：公开快照最多 128 项且仅对缓存的原始 UTF-8 字节计入 536870888 字节配额，验证结果对象、序列化字符串、客户端拼接和 JSON 解析等额外副本不计入该数，也没有跨客户端全局内存上限。节点单传输上限为 128 MiB、全部待传输的两份预留合计最多 256 MiB、最多 64 项；超限的本地请求在业务分派前拒绝，暂存满或传输中断须按实际提交边界处理，不能当成证明外部效果未发生。两种路径最终仍需物化完整 JSON，Node/SQLite 字符串上限和宿主可用内存仍适用，现有 SDK 对超过节点分块容量的完整 Decision/rewrite 仍无通用传输保证。

新 SDK 与旧服务互通时，旧服务忽略协商头并保留旧完整信封及原响应上限；旧 SDK 不理解新 assignment 字段或 v2 分块，不承诺新协调端与旧 SDK 二进制的滚动混部。已建立的新 SDK Session 对每次公开请求重新协商；代理须转发 v2 和节点预算相关头。首次握手前的响应预算来自本地回退值或所连接协调端的声明，恶意或错误端点仍可要求大量内存，不构成独立可信的本地内存预算。v24 以前缺 Attempt 原值上限的 deferred 报告仍缺正式原文查询和受控恢复出口，不能宣称旧合法记录兼容已完成。

## Checkpoint 摘要确认和固定期限

[修复前失败摘录](t20-evidence-2026-10-29/checkpoint-deadline-red.txt)使用真实 SDK、HTTP 代理和 SQLite：公布 R=1024、合法 Checkpoint 规范值 128002 字节，代理对每次续片注入 50ms 的受控网络延迟。原操作已持久提交、独立效果一次，但 SDK 在原有 5 秒总期限结束时仅收到 73 片，开始从头 `readCheckpoint`，导致相同慢链路反复读取而无法及时确认。

当前 SDK 对原 `checkpointAction` 和该 Context 发生不确定结果后的 `readCheckpoint` 协商私有摘要确认。协调端仍先执行原授权、原 Attempt/source、CAS、持久回执和适用租约门禁；若已保存完整 Checkpoint 的摘要与调用方持有的原值一致，返回绑定原 requestID、Session binding、operationID、revision 和完整规范 Checkpoint 的摘要。SDK 核对后根据自己持有的原 expectedRevision 和 value 重建相同回执，不从摘要推断未知内容。若摘要不匹配或服务器不支持此头，使用原完整响应流程；确认丢失或摘要被篡改仍按 uncertain 使用原 operationID 只读核对。每次节点调用原有的 5 秒**总期限没有改变**，公网 SDK 显式 timeoutMs 的总期限也没有改变；网络长期不可用时仍只能报告不确定，不能保证规定期限内一定确认。

普通未分片的 Node `report` 请求也显式协商版本 2 摘要回执，服务端必须先确认完整持久结论与请求结论相同，SDK 校验原绑定与结论摘要；未协商的旧客户端和旧服务仍使用原回执。这样即使请求小于上传分片阈值，其回显大于 R 也不会因回执传输而卡住合法改写。

[定向日志](t20-evidence-2026-10-29/checkpoint-echo-focused-green.txt)为 40/40，构建及消费者类型检查通过。其包含上述 1024 字节边界的修复后验证、伪造摘要和丢响应后的原身份只读恢复、真实 CAS 冲突不产生摘要、撤权及失效资格负对照、110 万字节 Checkpoint 原身份重投，以及 17482 字节 rewrite 报告在 R=2500 时通过 264 字节摘要回执完成且独立效果一次。摘要机制只优化发送者已持有完整原值的确认；仍依赖当前宿主、JSON 物化及其他既有资源限制，不解决本报告所列的旧 Attempt 隔离恢复出口或超大报告持久暂存问题。
