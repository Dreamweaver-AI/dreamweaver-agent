# 在途报告的降限重启容量

日期：2026-10-29（Asia/Shanghai）。本记录验证一项兼容修复，不代表 T20 或 P4 已完成。

> 2026-10-29 16:05 更新：以下 `3V` 预测容量是当时的实现和历史证据，已由协商后的 v2 分片路径替代，不再用于预估尚未收到的报告并抬高公共响应预算。历史红绿和变异记录保留；新的启动兼容证据及未解决的传输暂存上限见[后续记录](t20-predictive-budget-restart-2026-10-29.md)。

已派发的 Attempt 可能在协调端重启后才返回报告，即使取消或 fencing 已使它失去结算资格。启动时逐批读取各个已知 Attempt 持久固定的 `report_value_limit`；已派发、尚未入库的报告按原 Action 和已有有效取消投影，并为该 Attempt 的合法 Report 及运行中后续变化预留空间。值为 `NULL` 的旧 Attempt 上限未知，不按新配置猜测。所有已知 Attempt 的上限高水位还用于私有节点接收预算；公开 `maxValueBytes` 仍是当前配置。扫描在 claimAuthority 前后各执行，第二遍发现所需预算增长则拒绝激活并要求重试。

报告容量预留以规范化 JSON 字节计数：完整 `reported` 最多一份原报告，拆出的 result/evidence/measurements 合计最多一份，权威 outcome 或 unresolved blocked 最多再复制其中一份，因此为该报告预留 `3V`。其他 Attempt 的权威结果与 blocked 原因可以独立变化，各按可信 Attempt 上限高水位预留一份；未来 Checkpoint 按当前单值上限预留。取消原因在 cancellation/outcome 中最多两份，后续查询身份和新的 Attempt 节点身份分别再预留一个当前请求体预算。已有 Action 字段、已生效取消首因及固定 JSON/时间/身份结构单独构造投影；算术溢出或超出 Node 字符串硬上限时，协调端在激活前失败。该推导只适用于这里扫描的已知旧 Attempt 及 Action 观察，不能代替所有新域记录和内部作业的全域容量证明，也不承诺宿主一定有足够内存。

[真实 SDK/HTTP/SQLite 测试](t20-evidence-2026-10-29/inflight-report-capacity-restart-green.txt)在报告送达前拦截原请求：旧 `maxResponseBytes=8000`、`maxValueBytes=5000`，原 Attempt 的固定上限为 5000，报告为 3610 字节，独立效果已发生一次。根取消先固定 3000 字节原因并完成清理；随后协调端以配置 `maxResponseBytes=1024`、`maxValueBytes=128` 重启。结果公布足够大的有效响应预算，原报告在同一 Attempt 下持久并形成迟到观察，完整报告和 metrics 可查询，最终 ActionView 约 14 KB，取消原因和终态不变，独立效果和执行均只一次。

[隔离变异负对照](t20-evidence-2026-10-29/inflight-report-capacity-restart-mutation-red.txt)只移除待到达 Attempt 的报告投影，保留原 Attempt 上限高水位，并在隔离副本重新构建该副本 SDK。测试按预期失败：同一合法报告被替换为 `RESULT_CONTRACT_VIOLATION`；没有将模块加载失败或旧构建当作变异结果。

`report_value_limit=NULL` 的历史 Attempt 无法仅凭当前部署确定旧限额。相关原报告保留及隔离策略由独立测试验证；本扫描不声称能恢复已被旧版本丢弃、仅留下摘要的内容。现有公开 `maxResponseBytes` 对新域后续所有组合尚无完整证明，按小容量配置运行的新报告、等待历史和动态主体仍有单独保留的红测。
