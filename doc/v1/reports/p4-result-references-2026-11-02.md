# P4 报告结果与等待引用补齐（2026-11-02）

本轮继续处理大报告重复持久化，保持公开 SDK、Core 接口和 v4 测试装配门禁。改动尚未提交；工作区中其他既有 P4 改动保留。本报告接续 [Action 字段快照修复](p4-action-fields-2026-11-02.md)，不据此宣布 P4 完成。

## 改动与原因

1. **事务封存不再编码整批 JSON。** SQLiteStore 改用受限制 JSON 结构化复制，分别编码实际持久列；未决批次读取也使用复制，避免多个独立字段合起来先撞到单字符串上限。调用方仍不能修改封存批次，幂等身份、条件提交、Core/control 的 ValueStore 发布门禁保持。
2. **失败与核对结算复用原报告。** 新增 schema v42，不修改既有迁移。`execute` 的失败结果和 `reconcile.settled` 的成功／失败结果可供 Action 结果、Fact、结算历史共同引用。查询校验原报告来源、回执和结果摘要；取消不是可由 Capacity 报告采用的结果。无效成功输出依然结算为独立的有限校验失败，不把无效原文解释为失败结果。
3. **引用结果不再被等待链路复制。** 报告提交权威 Fact 后，Run 调度器用已有事实快照 CAS 决定等待赢家，保存 `wait-fact-witness-v2` 和历史投影，后续 frame 复用 `wait-ref-v1`。包含既有引用 Fact 的混合等待也走该路径。超时提交若读取了旧事实集合会失败并重读；已提交的超时不会被迟到事实改写。
4. **修复字段快照的启动预检。** 原预检在取得协调权前调用运行期 ValueStore 读取，重启会被 `EXECUTION_FENCED` 拒绝。现在预检只读取并核验有界块、UTF-8、摘要、发布来源和最终字段版本；正式业务读取的所有权检查保持。迟到内联报告针对字段快照的容量估算也使用此路径。

## 验证结果

构建、源码及消费者类型检查通过。最终定向检查 **12/12 通过**（含两个子用例），没有运行全量检查、压力测试、断电测试或双机测试。

三条新增真实 SDK／HTTP／SQLite 链路各使用 90,000 字节内容。输出仍完整可查询，原 Fact 送达 Driver，分页历史返回原结果，协调服务重启后来源证据仍可读取。

| 结果来源 | Action 快照 | 结果标记 | 等待记录 | 后续 frame 输入 | 结算回执请求 |
| --- | ---: | ---: | ---: | ---: | ---: |
| execute / failed | 1,066 B | 17 B | 447 B | 646 B | 1,172 B |
| reconcile / failed | 1,060 B | 17 B | 447 B | 646 B | 1,176 B |
| reconcile / succeeded | 1,063 B | 20 B | 447 B | 646 B | 1,176 B |

这些是引用元数据大小；原报告内容仍按块完整保留，不代表整库只占上述空间。每条链路 execute 只调用一次，核对路径各调用 reconcile 一次；本组用于验证存储与读取，不额外声称证明任意外部服务的效果语义。把引用结果标记篡改为 cancelled 的读取被拒绝。

其余选定验证包括：

- 65,536 字节人工整串阈值下，三个独立约 24 KB 字段仍可原子提交、重放；COMMIT 后确认丢失时可读取独立的封存批次并查询原回执。
- 原 v1 数据库迁移到最新版本，既有状态保留。
- 超限报告诊断、确认丢失重投、提交失败不确认、回收后去重及迟到报告保护。
- 既有超时用例验证过时事实快照被拒绝并重读。
- 原 v4 成功链路验证分块、另一 Action 续租、重启、历史和原身份复用；独立服务仍记录两次原效果。成功模板快照仍为 4 B，投影模板 1,255 B。

运行命令（工作目录 `package`）：

```powershell
npm run typecheck
node --import tsx --test --test-concurrency=1 --test-name-pattern='commit batch and unresolved|formal v1 database upgrades|referenced .* result keeps|test-only v4 real SDK|retries a changed fact snapshot|v4 verified oversized|v4 oversized report does not acknowledge|v4 late oversized' harness/test/persistence.test.ts harness/test/report-result-projection.test.ts harness/test/t20-v4-real-sdk.test.ts harness/test/t11-timeout.test.ts harness/test/t09-action-service.test.ts
```

日志：[最终类型检查](p4-result-ref-typecheck-2026-11-02.txt)、[最终定向检查](p4-result-ref-focused-2026-11-02.txt)、[启动预检缺陷修复前](p4-result-ref-startup-failed-2026-11-02.txt)。`git diff --check -- package` 未发现空白错误。

开发过程中还修正了新测试自身的配置和断言：遗漏必需的 concurrency、误写不可变请求列、未配置 spool 因而未走待测引用路径、用只读观察连接调用要求协调权的内部读取器、以及只查历史第一页。对应原始日志保留在 `.artifacts/p4-result-ref-*`，不将这些夹具错误计作产品缺陷。启动预检的 `EXECUTION_FENCED` 则是本轮测试证实并修复的实际缺陷。

## 尚未结项的范围

- 本轮复用了既有报告内容，未完成任意 Run 业务输出、Core 交接请求、远程观察、人工核对结果及大型输入／检查点的通用引用存储。Core 本身保存的是生命周期快照和结果类别，相关大值主要来自 Harness 的业务与交接记录。
- 部分大值解析、对象重建和 SQLite 操作仍在主线程；90 KB 功能验证不能代表极大负载、慢磁盘或持续竞争下的续租保证。
- 原生 JavaScript 单字符串限制、暂存资源回收和旧 SDK 混部等历史边界仍需按原清单处理。无公开限额缩减、无生产 v4 开启，T17、T20、P4 不在此报告中整体结项。
