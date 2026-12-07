# P4 Action 字段快照与领取重投修复

本报告描述未提交工作区，承接 [前一轮报告](p4-report-fix-2026-11-02.md)。未提交、未推送，没有将已有的 828/828 或其他轮次验收结果用于当前代码。

## 改动与保证

1. **其余 Action 状态的快照去重。** 新增 schema v41 和 `action-fields-v1`。超过内部 64 KiB 表示阈值的结果与观察不再重复内联到 Action 快照；小值保留原格式，既有 v40 成功快照引用继续可读。完整结果来自 Action 结果列／结果投影，最新观察来自不可变观察记录。延迟外键保证快照和观察可以在同一事务中先后写入，提交时不能留下悬空引用。没有扩大公开值上限。
2. **统一读取和元数据更新。** 查询、取消清理、人工核对和远程完成通过同一持久层读取边界处理字段快照。认领、派发、报告接收门禁和检查点更新使用明确区别于 `ActionView` 的内部状态类型，不解析报告内容。公开异步查询返回完整值并复核 revision；部分同步兼容入口保留分块解码，未声称所有解析都已移出主线程。
3. **来源和容量检查。** 分块报告的 reconcile／原始非法报告观察同样引用原报告，提交身份不重复嵌入报告原文。此前 reconcile 观察成为投影后，效果核对的锁内判据也绑定其不可变投影 ID。启动时按引用内容估算完整响应容量，验证源内容摘要，不把快照元数据大小误当成公开响应大小。
4. **超限确认语义不变。** 有限诊断、适用的暂停和原身份回执原子持久化成功后，返回 `{stored:false, diagnostic:true}`；它表示报告已处理，不表示 Action 成功。失败／未知提交不能确认，旧 Attempt 不能暂停新执行者或改写终态。
5. **领取重投固定请求内容。** 节点原来在同一 `claimRequestID` 重试时重新计算 `runAvailable`／`actionAvailable`，在途回调完成会改变请求内容。现固定整份首次请求，下一份新身份请求才使用更新后的槽位。未改 requestKey 冲突规则，也没有增加等待期限或租约长度。

## 验证

仅执行构建、源码／消费者类型检查和下列定向用例，没有运行 `npm run check`、全量 Core 测试、压力测试、变异矩阵或双机验收。

```powershell
cd package
npm run typecheck
node --import tsx --test --test-concurrency=1 --test-name-pattern='claim retry keeps availability|Action field snapshots|T12 valid-output|child completion and parent result|test-only v4 real SDK|v4 verified oversized|v4 oversized report does not acknowledge|v4 late oversized' harness/test/node-runtime.test.ts harness/test/action-field-snapshot.test.ts harness/test/t12-cleanup-observation.test.ts harness/test/t13-remote-completion.test.ts harness/test/t20-v4-real-sdk.test.ts harness/test/t09-action-service.test.ts
```

最终构建和类型检查通过，定向检查 **10/10 通过**（含两个子用例）：

- 一个存储用例覆盖非终态、失败、取消及远程四种状态，90 KB 值完整读取、检查点元数据更新、重启恢复，以及悬空观察引用整笔回滚；快照均小于 2 KB，元数据更新不读取报告内容。
- 真实 SDK 取消用例覆盖大结果在清理前到达，取消管理终态保留，外部成功仍可查询，已知效果不保留错误阻塞；重启后观察完整，快照小于 3 KB。独立外部服务只有原来的一次效果。
- 远程完成使用 90 KB 结果，验证父结果与子完成共同回滚，成功提交后查询返回完整结果，Action 快照小于 2 KB。
- v4 真实 SDK 用例覆盖分块、另一 Action 续租、确认丢失、重启、查询、分页及原 Action 复用。成功快照为 4 字节 JSON null，投影模板 1,255 字节，返回原 90,000 字节值；独立外部服务的实际效果仍为两次。
- 原超限用例覆盖诊断持久化、原文回收后的去重、提交失败不确认、确认丢失重投，以及迟到报告不影响新 Attempt／终态。
- 确定性节点用例使 Driver 在领取确认丢失期间完成。修复前同键重投的 `runAvailable` 从 false 变为 true，断言失败；修复后请求完全相同，下一新请求使用 true。

日志：[最终类型检查](p4-action-fields-typecheck-2026-11-02.txt)、[最终定向检查](p4-action-fields-focused-2026-11-02.txt)、[领取身份修复前失败](p4-claim-identity-red-2026-11-02.txt)。

过程中一次检查有两个失败：[原日志](p4-action-fields-focused-failed-2026-11-02.txt)。取消用例误用了同步轮询夹具，已改为同步存储读取并通过真实查询／重启断言。另一个是既有 v4 重启后输出校验等待超时；[节点错误诊断](p4-action-fields-diagnosis-2026-11-02.txt)显示 `REQUEST_CONFLICT`。上述同键内容变化已通过独立确定性用例证实并修复；最终真实链路通过，但未捕获此前失败现场两份领取请求的直接对照，不能声称它解释了所有既往网络波动。

## 仍保留的边界

后续进展见 [报告结果与等待引用补齐](p4-result-references-2026-11-02.md)：其中报告来源的失败／核对结果、引用 Fact 的等待链路以及字段快照启动预检已继续修复。下列清单记录本报告当时的范围。

- 本轮解决 Action 快照重复嵌入结果／观察，不等于整个 P4 已完成。远程观察与 Run/Core 部分记录、失败结果列和大型请求／检查点元数据仍可能保存完整 JSON；这些字段的通用分块引用不能由本次快照去重替代。
- 公开接口仍返回原生 JavaScript 值，完整值需要内存；单字符串运行时限制、大值主线程解析和慢磁盘下的调度保证仍未完整验收。
- 本轮未验收真实混部升级、断电和全量回归。v4 继续仅供显式测试装配，T17、T20、P4 不据此整体结项。
