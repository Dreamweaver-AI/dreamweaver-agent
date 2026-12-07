# P4 大报告局部修复 — 2026-11-02

工作目录为 `package`。在既有大量未提交改动上继续修复；本次未提交、未推送，未将整个工作区视为本轮成果。

## 修复与采用

- 复现了 90,000 字节合法结果仍被完整内联至 Action 快照的问题。此前首次结算不会建立快照引用，schema v34 也禁止发布引用。
- 新增 schema v40，不修改旧迁移校验和。已由引用报告确定成功的 Capacity Action 可以原子提交快照模板、结果来源、最新观察来源、控制记录与回执。保留原 revision、结果、快照和引用 CAS。
- 当前测试中 `actions.snapshot_json` 为 4 字节，模板为 1,255 字节。公开查询和分页仍返回完整 90,000 字节结果；内部 null 占位不会暴露为业务结果。
- 接通终态 `resolveAction` 的控制记录授权，避免同步内联读取器拒绝合法引用。补齐既有引用快照后续处理普通报告、reconcile 报告及无效报告的表示；原成功结果不随最新观察改变。
- 超限诊断和持久处理确认在接手时已存在。保留其 `{stored:false, diagnostic:true}` 成功确认语义，并验证诊断、当前 Action 暂停及去重回执原子提交；确认丢失可重投，回收原文不丢失回执，旧 Attempt 不影响新执行者或终态。

## 验证范围

按本轮约束，仅构建、类型检查和四组定向用例。没有启动 `npm run check`、全量 Core 测试、压力测试、变异矩阵或双机测试。

```powershell
npm run typecheck
node --import tsx --test --test-concurrency=1 --test-name-pattern='test-only v4 real SDK|v4 verified oversized|v4 oversized report does not acknowledge|v4 late oversized' harness/test/t20-v4-real-sdk.test.ts harness/test/t09-action-service.test.ts
```

最终结果：构建、源码及消费者类型检查通过；四组用例共 **6/6** 通过（含两个子用例）。

1. 真实 SDK / HTTP / SQLite 的 90 KB 报告，另一 Action 续租，报告确认丢失，结算前重启，完成后重启查询与分页、复用原 Action 再等待、终态取消与管理拒绝；独立外部服务始终只有原来的两次实际效果。
2. 超限诊断持久化、有限诊断内容及原文回收后的重投确认。
3. 提交前失败不能确认；提交完成但确认丢失后原身份重投。
4. 迟到超限报告不能暂停替代 Attempt 或改写终态。

日志：[类型检查](p4-report-fix-typecheck-2026-11-02.txt)、[定向验证](p4-report-fix-focused-2026-11-02.txt)。修复前的快照断言失败保存在 `.artifacts/p4-fix-snapshot-red-2026-11-02.txt`。

开发期间真实链路用例曾在重启后的输出校验等待处超时；本轮没有充分证据归因，也不将最终通过解释为已消除全部时序波动。失败诊断已在用例中保留工作项与作业状态、请求计数，未通过延长租约或等待期限掩盖问题。

## 未完成边界

- 只开放已有引用成功结果的 Capacity Action 快照。非终态、失败/取消终态、远程 Action 以及首次模板过大的路径仍可能内联大值，未完成所有存储路径的统一去重。
- 读取公开完整值仍需要构造 JavaScript 对象；没有证明极大单字符串、慢磁盘或任意负载下的续租保证。
- 本轮未做旧 SDK 混部、断电或全量回归验收。以前的 828/828 不适用于当前工作区。
- **v4 继续仅供测试装配，T17、T20 和 P4 不据此结项。**

后续工作区修订见 [Action 字段快照与领取重投修复](p4-action-fields-2026-11-02.md)。上面的未完成边界是本报告生成时的状态；后续修订补齐了 Action 其余状态的快照表示，P4 仍不据此整体结项。
