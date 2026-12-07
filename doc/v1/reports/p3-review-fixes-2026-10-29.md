# P3 复审修复与补充验收

交付日期：2026-10-29（Asia/Shanghai）；验证主要执行于 2026-10-28 晚间。分支 `feat/harness-v1-p0-t01-t02-20261026`，修复前 HEAD `155ff355b6f88ab60e9f6fc123142ac196488deb`，实现及测试提交 `81144238a8e977b71adca04212842c0e5b5a39e7`。实现仅位于 `package`，未修改 Core、公开 SDK 导出或数据库迁移。

SPEC `45d2a3e0c4c440ae0020edd6c25b240b21e04ae5`、CONTRACT `3e5cda977fc2fabf5573113a1c9f8653953509fd`、DESIGN `b84e7088c6970036c46a614b988210fbb71348af` 保持不变。本次 TASKS blob `e59e01557a3023b7aa94ba070e9efbd41b063b3e` 仅更新任务状态及证据引用。环境：Windows x64、Node.js `v24.17.0`、npm `11.13.0`。

## 三项缺陷修复

1. **已有原回执的取消控制提交恢复**：本地封存控制批次、Run/work/Core 前态及原 epoch；intent 必须确认 Core 返回 rejected 且控制槽已释放，才可关闭问题连接、取得新 epoch，按原 operationID 核对完整回执和前态。吻合后恢复原取消工作，不创建业务 frame，不绕过其他 live Core unknown。通用 `cancel.control_*` 隔离规则没有删除。恢复用的 reset 自身结果未知时也按同一封存机制处理。
2. **取消后确定核对可关闭对应未知原因**：授权 operator settle 或 reconcile.settled 的合法确定结果，须与原未知报告/取消标记，或前一可信 retryable/unresolved 核对原因关联。所有实际 execute 尝试都必须有不可变的最终回报，数量与 executionCount 一致且无冲突；租约过期、普通 diagnostic 或 finishedAt 不能单独证明执行已结束。提交锁内复核完整报告集合、归属、内容及 Action 条件。取消终态、settledAt、Run completedAt 和 acceptedAsOutcome=false 保持不变。在途、无效输出、冲突和未加工额外报告均保留阻塞。支持先 retryable/unresolved、后取得确定结果的连续核对。
3. **Agent Action 管理拒绝**：resolve 在读取 Capacity 专属工作前持久保存 INVALID_ARGUMENT 拒绝回执。同键查询与重放找回原拒绝，不同内容或操作复用该键返回 REQUEST_CONFLICT，不创建观察或 Capacity 工作。

修复前管理探针 **0/3**，见[失败日志](p3-review-management-red-2026-10-28.txt)；相同探针修复后 **3/3**，见[通过日志](p3-review-management-green-2026-10-29.txt)。控制提交问题使用真实 DatabaseSync COMMIT 成功后抛错复现，非仅在正常 commit 返回后模拟异常。

## 新增验证与阶段结论

| 范围 | 新增验证及独立判据 | 结论 |
| --- | --- | --- |
| T14 | 2 项：两个执行节点形成三层树；中间 Run 成功、后代清理一项已提交另一项挂起后 SIGKILL，第二个协调子进程不注册业务实现也能完成原清理。父取消后目标延迟领取，Driver 和提供方收件为零。原树、映射、frame、预算、Attempt、执行次数和首因保持 | 结合既有祖先门禁、V24 负对照、核对竞争及预算测试，V24–V26、V29 对应断言满足，T14 结项 |
| T15 | 13 项：持久管理拒绝；operator/reconcile 关闭已知效果；连续核对；在途、无效输出、冲突及提交瞬间竞争不误清；未加工额外报告不阻碍保存观察。独立 HTTP 提供方使用另一个 SQLite 数据库记录效果，业务预算耗尽后仍可核对 | 结合既有 resume、准备期限、权限/revision、响应丢失和 recheck-only 进程恢复，V07、V19、V23、V27–V29 对应断言满足，T15 结项 |
| T16 本次修复 | 20 项：arm/intent × 初始/活动 Run × COMMIT 前后/缺失/错误回执；其他 Run 的 live unknown 不解冻；reset 自身 COMMIT 前后故障。[定向日志](p3-review-controls-2026-10-29.txt)包含原操作、Run/frame 和 epoch | 关闭已确认的控制提交冻结缺陷，不代表 T16 全部完成 |

真实清理进程测试最终日志记录旧 PID `73384`、恢复 PID `58676`，根 Run `c3c424f9-cbb4-4ae0-89f1-039ffb51af28`，中间 Run `cfab887c-04a7-4afe-ae4f-d028b608833f`，孙 Run `29ed55d4-e5ce-494d-a85d-ea6755cd76e0`。部分已清理 Action `83eefc7f-d545-40b4-a612-11d03dd43c3a` 与恢复清理的 Action `fbf8ab73-64c5-47ba-9cac-54068432125d` 沿用原身份；原树和提供方原回执由断言逐项核对。见[完整日志](p3-review-fixes-2026-10-29-check.txt)。测试中的独立 SQLite 及临时资源在结束时清理，文本诊断保留关键关联身份。

已有 `t14-recheck-race` 三项使用的是唯一 execute 已返回最终报告、旧节点停止且提供方已确认的场景，因此其旧“始终保留 blocked”断言改为清除对应原因；取消终态、时间、只核对模式、一次实际请求等断言保留。新负面用例单独验证仍有在途/冲突时不清除，未以删除保护断言替代修复。

## 完整检查及未归因波动

修复前独立基线为 Harness 492/492、Core 76/76。本次新增 35 项，最终运行 `npm run check` 退出 0：构建、项目及消费者类型检查通过，Harness **527/527**、Core **76/76**，无失败、取消或跳过；[完整日志](p3-review-fixes-2026-10-29-check.txt)。该次检查通过 NODE_OPTIONS 加载[临时网络诊断入口](p3-network-diagnostic-2026-10-29.mjs)，只记录脱敏错误码与连接信息，不自动重试、不修改业务结果或故障注入。正式源码没有这些诊断钩子。

必须同时保留失败历史：

- [第一次完整检查](p3-review-fixes-first-2026-10-28-check.txt)：522/527，先发生原有 live suspend-after 观察超时，随后四项连接 TRANSPORT_UNCERTAIN；Core 阶段未运行。
- [第二次完整检查](p3-review-fixes-second-2026-10-28-check.txt)：458 通过、68 失败、1 项取消；失败扩大到不同文件的连接/超时，Core 阶段未运行。
- 单文件重复两次各 13/13（[第一次](p3-network-single-1-2026-10-29.txt)、[第二次](p3-network-single-2-2026-10-29.txt)）、[相邻并行 23/23](p3-network-adjacent-2026-10-29.txt)、另一次诊断子集 26/26。强制目标 suspend 超时的[隔离负对照](p3-network-forced-timeout-2026-10-29.txt)仅目标失败，后续四项通过，不能把原失败直接归因为前一用例清理污染。
- 只读系统观察显示 TIME_WAIT 曾达到 15,724，动态 TCP 端口范围为 49,152 起共 16,384 个；但没有捕获能确定端口耗尽的 EADDRNOTAVAIL/ENOBUFS，**前两次波动根因尚未确认，也未宣称已修复**。没有修改系统网络配置、生产 Transport、测试期限或并发数。

新增晚领取测试初稿曾把 SQLite 返回行直接与普通对象深比较，且提供方数据库置于另一个夹具先清理的目录，导致 Windows 清理顺序问题；已改为字段断言及独立提供方临时目录。该组合运行被显式终止，[中间日志](p3-review-fixture-failed-2026-10-28.txt)保留，不当作完整检查成绩。新增测试的 nullable 类型检查问题通过显式存在性断言修正，没有改变运行语义。

归档日志为 UTF-8，仅规范换行和行尾空白；测试凭证不包含真实账户秘密。`git diff --check` 通过。

## 仍未完成的范围

后续更新：下面所述非 Core 无回执缺口已由提交 `6d04b9c` 修复，并补齐意图、报告、检查点与续租的 COMMIT 故障回归，见[最新记录](t16-noncore-recovery-2026-10-29.md)。下面保留本记录原交付时的剩余范围；T16 与默认并发网络错误仍未全部关闭。

T16 保持未勾选：本次只关闭有完整原证据的本地控制提交恢复。没有原回执、又缺乏完整未提交证据的其他非 Core 操作仍保守冻结；更多效果边界、双恢复者及旧执行者竞争的指定闭环仍按原 T16 记录继续验证。连接波动也作为未归因限制保留。P3 不宣称整体达到出口；本机进程终止不等同断电或 T23 双主机验收。
