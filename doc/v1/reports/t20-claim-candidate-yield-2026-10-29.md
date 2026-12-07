# 领取候选按项读取与让位

日期：2026-10-29（Asia/Shanghai）。本记录是增量证据，不单独表示 T20 或 P4 完成。

节点领取原先每次最多将 64 个完整候选行加载进 JavaScript，即使只会领取其中一项。现在 validation、start、wake、finalize、driver 和 Action 各按原排序一次读取一项；跳过不适用或无权候选后让出事件循环，重新验证 worker、协调端权威、当前会话、claim gate 和原 claim 回执，再用更新后的时间查询下一个候选。原 session/round/分配状态 CAS、绝对期限、旧所有者检查和提交后原资格校验仍保留。选中 validation 和 Driver 候选只解析一次；Action 路由仅读取执行所需字段，不批量物化完整 Action 快照，并保留固定请求及目标校验。

[竞争与候选测试](t20-evidence-2026-10-29/claim-candidate-yield.txt) 4/4：三个 200 KB 候选中，先跳过两个无权主体，两个相同 claim 并发得到同一原回执且只有一次分配；quiesce、轮次截止和 worker 撤权各在让位期间先发生，后续候选不能被错误分配。[T04/T19/降限重启回归](t20-evidence-2026-10-29/claim-one-row-regression.txt) 34/34 通过。

此前 [16 MiB 原报告并发续租红测](t20-evidence-2026-10-29/large-report-renewal-worker.txt)显示另一 Action 失去原租约。改动后的[一次完整实测](t20-evidence-2026-10-29/large-report-claim-one-row.txt)通过，最大事件循环停顿约 1.71 秒，原 3 秒租约、两个 Attempt 与独立效果保持；另连续三次均通过，最大停顿约 1.59–1.65 秒。以上为具体环境结果，不是任意负载下的硬实时保证。

单个大型 payload 的 SQLite 查询、JSON 处理和最终事务仍可能占用事件循环；SQL 的路由表达式也可能扫描大量文本。按项读取限制一次物化的候选数，并不能证明总磁盘、内存或租约延迟上界。受限制平台、磁盘拥塞、极大的合法值或持续并发仍需进一步验证。
