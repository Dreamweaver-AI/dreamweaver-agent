# T16 非 Core 无回执恢复与检查点重投

最终更新：其余控制恢复、宿主诊断、竞争和 V18 负对照已在 [T16 闭环验收](t16-close-2026-10-29.md)完成。下文的不结项表述是当时状态。

后续更新：本记录的并发连接问题已定位到服务端 1 秒保活与 Node 24 客户端安全缓冲相抵，修复及正式默认并发完整检查见 [HTTP 保活验收](http-keepalive-2026-10-29.md)。下文保留本记录原交付时的失败证据；T16 其余范围仍未结项。

日期：2026-10-29（Asia/Shanghai）。分支 `feat/harness-v1-p0-t01-t02-20261026`，基线 `d9c7d372fecfdb602326424a88747d8bcd2e735a`，实现及测试提交 `6d04b9cf21dda3c4a9de4bc2a377743bc2900c53`。修改限于 `package`，未修改 Core、数据库迁移、公开 SDK 导出或 Transport。

SPEC blob `45d2a3e0c4c440ae0020edd6c25b240b21e04ae5`、CONTRACT `3e5cda977fc2fabf5573113a1c9f8653953509fd` 保持不变；DESIGN `d80ef4b5dd5422cbb6e0366fb64032645a997e26` 在 D07/D09 补充检查点重投及非 Core 恢复的内部机制和前提；本次 TASKS blob `1a65a857c76a575b78a2c5da99b2eb8cac28e360` 更新证据及剩余范围。环境：Windows x64、Node.js `v24.17.0`、npm `11.13.0`。

## 修复与成立条件

此前非 Core 批次提交结果未知时，Engine 已关闭旧连接并取得新 epoch，却在查无原回执后无限期冻结当前实例。该路径不应套用 Core proposal 安装前态的证明要求。

本次仅在原有 fence 正常完成、没有在途或 unknown Core、查询真实成功且原回执不存在时调用 `finishRecovery()`。其依据是同一数据库的连续历史、业务写入与唯一且不可删的原 operationID 回执同事务提交；旧提交路径已关闭并隔离，原事务不能迟到提交。这里不需要全库 witness 未变，不生成 rejected 回执，也不由恢复器重放旧 SQL 批次。

`core.*`、`cancel.control_*`、在途 Core 迁移及 live Core unknown 仍被排除。旧连接关闭未确认、代次交接或最终权威复核失败、回执读取异常、已有回执身份不符时不解冻。数据库回退/替换/损坏不在“连续原库”前提内，继续按 D12 灾难恢复规则隔离；本地事务未提交不能证明外部效果未发生。

回归发现第二个卡点：节点在检查点 COMMIT 前失败后只反复查询 null，原保存不能结束。[失败日志](t16-noncore-checkpoint-red-2026-10-29.txt)中原保存仅一次、查询数百次、检查点 revision 和提供方实际收件均为零。现由原节点核验资格后重投完全相同的 checkpoint RPC，保留原操作 ID、Action/Attempt、grant、期望 revision 和 value；未知保存期间仍持有 CHECKPOINT_BUSY 槽。即使当前 grant 已续期，也不用它改写原请求；过期、取消或失权不能复活旧保存。收到原回执也须核验当前资格后才能解除本地推进锁。

## 正式回归

新增 **18 项**，所有场景及原操作、Run/Action/Attempt、代次、实际收件等关联身份见[完整串行日志](t16-noncore-recovery-serial-2026-10-29-check.txt)。

| 文件与范围 | 独立判据与结果 |
| --- | --- |
| `t16-noncore-effects.test.ts`：8 项 | 意图、结果报告、检查点的真实 SQLite COMMIT 前后故障。SDK 节点保持原 RPC 参数及操作身份，Action/Attempt 不变；execute 一次、reconcile 零次，独立 HTTP 提供方另一 SQLite 实际请求/效果各一次。检查点 revision 仅一次；缺回执后取消/过期的两项负例原保存仍一次、revision 零、提供方收件零 |
| `t16-noncore-fencing.test.ts`：7 项 | 回滚失败使原事务确实 active，必须关闭后才能核对；关闭确认丢失、恢复途中被接管、已有回执 kind/request 不符、查询 I/O 失败、其他 live Core unknown 均保留隔离。正例能重新握手、查询并以原键完成取消；不因重开直接重放批次 |
| `t16-noncore-lease.test.ts`：3 项 | 正式租约服务、Engine 扫描及真实 SQLite renew COMMIT 前/后/回滚失败。恢复不自动续期；显式原 renewRequestID 重投才采用确定结果，同键重放不延长期限。本地 LeaseClock 过期及旧 owner epoch 不复活。此组为内部服务/事务验证，不冒称完整节点 RPC 链路 |

旧 `t16-noncore-unknown` before 用例先按新要求运行失败，再验证同实例可握手、getCommand=null、原键完成取消且原 operationID history 唯一；[红日志](t16-noncore-unfreeze-red-2026-10-29.txt)。检查点最初的六项事务回归中五项通过、before 保存卡住，按上述节点修复后六项及两个失效负例通过。

旧 T09 检查点用例原先人为隐藏已有回执并要求继续等待，现验证原请求重投找回同一回执；扣住重投响应时仍 CHECKPOINT_BUSY，不重复 checkpoint.committed、revision 或外部效果。cycle/bigint 输入保护保留。

旧 T05 before-COMMIT 用例把整个实例冻结作为隐含顺序屏障，修复后实际出现合法 applied，而非 pending。测试现在用明确的仅测试屏障固定“原期限先到”：期限前 pending、无拒绝/Run/原 applied 回执；节点停用且原期限到达后，按正常 VERSION_UNAVAILABLE 拒绝，原键回放不重新接管。after 分支仍验证唯一 Run/原回执。该修改不把未知结果直接改报 rejected；[原失败](t16-submit-unknown-red-2026-10-29.txt)、[修正后 2/2](t16-submit-unknown-green-2026-10-29.txt)。

## 定向变异验证

在 `.artifacts` 隔离源码副本执行，正式 `run.ts` 前后 SHA256 相同。隔离基线三个用例通过，三个变异各自使对应断言失败；[汇总](t16-noncore-mutations-2026-10-29/summary.json)及目录内函数片段、日志保留实际变异位置与退出码。

- 删除 `unknownCores` 门禁：原本应继续冻结的用例失败。
- 错误回执仍解冻：回执身份保护用例失败。
- 在旧 active 事务上提前查询：确认到达变异路径，原恢复顺序判据超时失败；底层旧事务读保护仍生效，没有把旧连接记录当成权威证据。

这与普通错误输入负例分开记录；没有把负例通过冒称 mutation 已执行，也没有把变异进入交付配置。

## 全量检查与连接限制

构建、项目及消费者类型检查通过。最终运行 `npm run typecheck`、`node --import tsx --test --test-concurrency=1 harness/test/*.test.ts`、`npm run test:core`，**串行完整回归 Harness 545/545、Core 76/76**，无失败、取消或跳过；[完整日志](t16-noncore-recovery-serial-2026-10-29-check.txt)。正式测试条目及断言均保留，package 脚本的默认并发数未修改。

**默认并发 `npm run check` 没有通过，不能将其记为绿色：**

- [首轮](t16-noncore-recovery-first-2026-10-29-check.txt)：529 通过、16 失败；含旧 T05 顺序假设，以及恢复超时/连接失败。随后修正上述测试屏障。
- [附加只读网络诊断的一轮](t16-noncore-recovery-parallel-2026-10-29-check.txt)：530 通过、15 失败，Core 阶段均因 Harness 非零未运行。捕获 `connect` 的 `EADDRINUSE` 共 860 次（节点 845、公开 RPC 15），涉及四个进程、九个端点；两项 core.complete 失败可与同一时段原生连接错误直接关联。这确认本轮存在客户端本地地址分配/冲突错误；没有 AFD/系统事件证据，不能宣称整个端口池耗尽已完全证明，也不回推此前所有超时的根因。参见 [Windows connect 错误定义](https://learn.microsoft.com/en-us/windows/win32/api/winsock2/nf-winsock2-connect)与[端口耗尽诊断要求](https://learn.microsoft.com/en-us/troubleshoot/windows-client/networking/tcp-ip-port-exhaustion-troubleshooting)。

“完整业务错误响应会销毁连接”的源码推断经真实 HTTP 探针被否定：完整 typed rejected/uncertain 与节点错误在基线代码下共用一个 socket，无自动重发；partial/timeout 才建立新连接。该实验没有作为新正式测试要求提交，**没有修改 Transport 或系统网络配置**。因此这里只记录网络资源压力及其证据，不宣称已修复并发连接问题。

原始日志保留于 `.artifacts`；归档为 UTF-8，仅规范换行和行尾空白。`git diff --check` 通过。测试使用本机 HTTP、独立效果数据库、受控时钟和真实 SQLite 事务边界注入，不冒称断电或双主机故障验收。

## 剩余范围

本项非 Core 恢复与检查点重投已实现。T16 仍保持未结项：Core/取消控制未决的恢复与隔离范围、宿主可诊断状态、其余指定恢复负对照及 Engine 级多恢复者验收继续单列。默认并发检查的连接分配问题也尚未解决；不能据串行成绩宣布完整 P3 出口通过。
