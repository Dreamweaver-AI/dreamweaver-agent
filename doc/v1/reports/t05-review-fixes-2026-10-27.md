# Harness v1 T05 复审修复记录

日期：2026-10-27（Asia/Shanghai）。实现及契约修订提交：`5791a126ea2e17dd931c3f2969bdccb57c6eb46d`。分支：`feat/harness-v1-p0-t01-t02-20261026`。本记录补充[原 T05 验收](t05-2026-10-27.md)，保留原记录的历史结论。

## 修复与语义决定

1. **已登记命令的调用确定性。** 原实现把等待期间的认证失效、撤权或协调端失权作为 rejected 返回，但原 pending 命令仍可能继续接管。现在区分动态读取失败与权威拒绝回执：同一次调用已确认登记后，无法取得终结回执时返回 uncertain，不向失效凭证返回结果；首次门禁拒绝与实际持久 rejected 回执仍确定拒绝。有效调用方按原键恢复，最终只创建一个 Run。
2. **有界准备调度。** 原实现由每个等待者扫描所有 pending 完整请求。现在只有一个合并调度器，按 `(created_at,principal_id,request_key)` 键集每批读取最多 16 个窄键，逐个处理，批间 setImmediate 让出事件循环；仅唤醒对应命令的等待者。v8 追加覆盖索引，v1–v7 的迁移及校验和保持不变。
3. **请求体门禁。** CONTRACT v0.5 §4.1 明确当前 `maxPayloadBytes` 先于业务幂等回放；不增加历史请求专用读取通道。较大的原请求不能通过新门禁时，使用较小的 getCommand/getRunByRequestKey 查询。降低业务值或运行预算上限不会重算已接管结果。
4. **默认预算。** pending 保存原请求的显式 overrides，最终接管合并当时的宿主默认值，并复核当前部署允许范围；完整 limits 随 Run 固定。该决定保持 v7 数据语义，未追溯猜测旧默认值。

## 验证

在独立 `package/` 执行 `npm run check`，退出码 0：构建、类型检查、独立消费者检查通过；**Harness 163/163，Core 76/76**，无失败、跳过或取消。环境沿用本机 Windows x64、Node.js 24.17.0。完整输出见 [check 日志](t05-review-fixes-2026-10-27-check.txt)。

新增 9 项回归：

| 位置 | 核验内容 |
| --- | --- |
| [submit-certainty.test.ts](../../../harness/test/submit-certainty.test.ts) | 真实 SDK/HTTP 下凭证轮换、同库协调端接管、撤权及恢复授权；首次未认证/旧端点新请求仍拒绝；权威拒绝不被误改 uncertain；命令和 Run 数量独立核对 |
| [submit-scheduler.test.ts](../../../harness/test/submit-scheduler.test.ts) | 96 个同键等待者只触发一次合并扫描；51 个同时间、跨三主体且重复 requestKey 的命令分为 16/16/16/3 条；事件循环屏障确认批间让出；队尾使用真实领取/报告结论接管唯一 Run |
| [submit-defaults.test.ts](../../../harness/test/submit-defaults.test.ts) | pending 跨重启采用新默认值并保留显式 override；接管后再次改默认值不改变原 limits；收紧最大限制使原 pending 持久拒绝且不建 Run |
| [persistence.test.ts](../../../harness/test/persistence.test.ts) | v7 升级保留原命令与迁移记录；首批及后续键集查询均使用覆盖索引，不产生排序临时树 |

调度测试使用查询计数、事件循环屏障、SQLite 记录及真实纯作业回执，不依赖机器耗时阈值。原有输入校验、期限、指针切换、响应丢失和 COMMIT 前后 unknown 回归也全部重跑通过。

## 关闭范围

T05 已完成，TASKS 只关闭根 submit 接管及相关子断言。此轮未增加 Driver/frame、Core start、业务租约、Capacity 执行、取消或恢复能力；后续从 T06 开始。未进行新的双机、断电或高可用验收，也不承诺无限新增负载下的固定队列重访时延；完整背压与上限验收仍属 T20。
