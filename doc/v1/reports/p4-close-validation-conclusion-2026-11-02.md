# P4 普通校验结论来源收尾

静态追踪确认：普通 rewrite 的合法大 `ValidationConclusion.rewritten` 在 `validation.reported.request`、`validation_jobs.report_json` 和持久 result 中重复内联。70 KB 改写值配合 64 KiB 单条完整 JSON 编码测试阈值直接复现，见 [修复前日志](p4-close-validation-conclusion-red-2026-11-02.txt)；没有降低公开业务限额。

超过 16 KiB 的结论复用既有 ValueStore 分块暂存，以 `validation-conclusion-ref-v1` 保存。新 schema v56 增加原协调代次的暂存登记、来源发布守卫，并在新迁移中替换既有校验报告守卫以支持结论来源；旧迁移校验和不变。发布来源、接受原 job 和保存原操作回执保持同一短事务；SDK 仍收到完整原生结论，未增加上传协议或公开类型。

来源核对原 worker、业务主体、固定 job/payload（含目标版本、策略及授权上下文）、round、assignment/epoch、原提交回执和已发布 manifest。重投按完整规范 JSON 字节比较结论，不以摘要代替提交证明或授权。分块暂存及读取之间复查权限和原作业资格；循环内复用固定 payload 字符串身份，避免反复重建完整输入。未采用暂存只按 abandoned 或已隔离的旧协调代次回收，COMMIT 未知不提前标为失败。

读者覆盖 dispatch preparation 改写、Run/submit 推进、Core 恢复比较与 dispatch 证据、报告输出验证、人工补录验证及远程完成来源证明。旧内联结论继续读取，未改写不可变历史。

实际完成两个不同的 HTTP/SDK 定向用例：

- [正常改写及新报告单值限额门禁：1/1](p4-close-validation-conclusion-normal-2026-11-02.txt)。Capacity 收到完整 70 KB 改写值，只执行一次；三个持久入口均为紧凑来源，只有一个已发布值，暂存清零，协调服务重开后完成结果仍可查询。用直接节点服务调用补查新报告不能绕过既定单值限制。
- [SQLite COMMIT 成功后丢确认：1/1](p4-close-validation-conclusion-recovery-2026-11-02.txt)。原结论被找回，rewrite 回调和 Capacity execute 均只调用一次，不新增第二个来源。

中间 [混合运行](p4-close-validation-conclusion-2026-11-02.txt) 的失确认场景失败；[诊断](p4-close-validation-conclusion-diagnosis-2026-11-02.txt)表明原请求相同，但 SQLite 操作指纹还绑定 `valuePublications`，通用回放未携带它。修复为携带原发布证明后，仅重跑失败项并通过。并行接线期间的一次 `await` 非 async 加载失败未计作验收；正常场景补充限额负断言后单独重跑通过。

以上为同机、小载荷、存储故障注入与服务重开验证；没有运行全量检查、压力矩阵、双机或断电验收。v56 的综合类型检查和 P4 总体出口由本轮总报告统一记录。
