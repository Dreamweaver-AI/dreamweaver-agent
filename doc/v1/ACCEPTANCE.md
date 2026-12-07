# Harness v1 正式证据索引

T24 复审收尾见 [默认测试入口及验收超时修复](reports/t24-optimization-2026-11-05.md)。本次只修改测试/验收设施，原运行时与运维工具证据保持适用；新增摘要不覆盖原归档。

审计日期：2026-11-05，Asia/Shanghai。对照 [TASKS §4–5](TASKS.md#4正式验收矩阵) 的 **V01–V40 全部必要分支**，下列状态是当前工作区的证据适用性结论，不是把历史测试数转抄为本轮成绩。结论：40 项首版要求已满足；T24/P5 达到约定出口。公共契约仍待审阅，包仍 private，生产 v4 关闭。

## 身份、版本、时间与证据继承

当前实现标识统一为基础提交 **`8b1352888e010b58ce57ee983cf6b0d38fb32b6f`＋工作区 SHA-256**，逐源码、测试、示例与脚本见 [最终源码清单](reports/t24-evidence-2026-11-05/source-hashes.json)。不是只审计 HEAD，也不是将源码哈希当作运行成绩。规格为 SPEC 确认基线 2026-10-26、CONTRACT v0.5 讨论稿、DESIGN 草案；本轮仅同步既有 spool 声明、交付状态、readiness 和恢复隔离/查询诊断说明，没有删减 SPEC。文档实际字节摘要同在清单。

每行的“证据包”同时继承下表的实现标识、执行时间、规格版本和环境；更细原键/Run/Action/Attempt/frame、故障点、提供方记录及日志由报告内链接展开。旧临时库已清理的报告明确说明只保留了哪些日志身份，不能声称仍保存完整数据库。

| 证据包 | 实现/执行环境与时间 | 可复核记录及适用条件 |
| --- | --- | --- |
| P0/T03–T06 | 报告内各完整提交及 SPEC/CONTRACT/DESIGN blob；2026-10-26/27，Windows x64/Node 24.17.0/SQLite 3.53.0 | [P0 复审](reports/p0-review-fixes-2026-10-26.md)、[T03 复审](reports/t03-review-fixes-2026-10-26.md)、[T04 复审](reports/t04-review-fixes-2026-10-27.md)、[T05 复审](reports/t05-review-fixes-2026-10-27.md)、[T06](reports/t06-2026-10-27.md)；报告直接链接完整执行日志 |
| P2 | T07–T12 各实现提交与 `8bc37f4` 身份日志；2026-10-27，Windows/Node 24.17.0 | [P2](reports/p2-2026-10-27.md)、[复查修复](reports/p2-fixes-2026-10-28.md)；各阶段“未完成”由后续集成补足，不覆盖历史报告 |
| P3/T16 | T13 修复 `a677cdf4…`、P3 复审 `81144238…`、T16 结项 `9a4d450c…`；2026-10-28/29，Windows/Node 24.17.0 | [T13 修复](reports/t13-fixes-2026-10-28.md)、[P3 复审](reports/p3-review-fixes-2026-10-29.md)、[T16 结项](reports/t16-close-2026-10-29.md)、[非 Core 恢复](reports/t16-noncore-recovery-2026-10-29.md)；逐条区分正常重开、COMMIT 注入与真实子进程强杀 |
| P4 | T17/T18 `6b69edbd…`，后续 P4 收尾为 `e0a9a49a…`＋当时工作区；2026-10-29–11-02，Windows/Node 24.17.0 | [T17](reports/t17-2026-10-29.md)、[T18](reports/t18-2026-10-29.md)、[T19](reports/t19-partial-2026-10-29.md)、[P4 收尾及子报告](reports/p4-close-2026-11-02.md)；schema 56 和新增来源的有限回归覆盖更早受影响读写路径，早期 T20 红例不算通过 |
| T21 | `ba62c15c…`＋示例工作区；2026-11-03 01:04–01:05，Windows/Node 24.17.0；后续辅助函数复核为 11-05 | [T21](reports/t21-2026-11-03.md)、[辅助函数优化](reports/t21-optimization-2026-11-05.md)；隔离 caller/worker，真实 tarball/编译/运行/提供方回执 |
| T22 | 当前基础 HEAD＋报告 manifest/复审 SHA；2026-11-05 13:33–13:41 及复审时间，Windows/Node 24.17.0 | [17 场景](reports/t22-2026-11-05.md)、[manifest](reports/t22-evidence-2026-11-05/manifest.json)、[复审](reports/t22-optimization-2026-11-05.md)；旧 readiness 代理证据被正式门禁定向实测补充，不能拿旧错误行为验新启动器 |
| T23 | 同基础 HEAD＋[部署/源码索引](reports/t23-evidence-2026-11-05/source-hashes.json)；2026-11-05，Windows `hz` 与 Linux `862d258a8213`，均 Node 24.17.0 | [七场景](reports/t23-2026-11-05.md)、[独立效果与主机/进程索引](reports/t23-evidence-2026-11-05/index.json)、[设施复审](reports/t23-optimization-2026-11-05.md)；复审是离线包核对＋本机定向验证，没有新双机成绩 |
| T24 | 本页当前标识；2026-11-05，本机 Windows 10.0.26200/x64、Node 24.17.0、SQLite 3.53.0、TS 6.0.2、tsx 4.23.15 | [环境](reports/t24-evidence-2026-11-05/environment.json)、[本轮报告/命令与首次失败](reports/t24-2026-11-05.md)、[完整目录](../../.artifacts/t24-20261105-08/)；UTC JSON 时间加 8 小时是本地时间 |

审计的代码影响分析见 [逐文件历史比较](reports/t24-evidence-2026-11-05/historical-source-comparison.json)。T22 readiness 的 bootstrap/server 与复审摘要一致。T23 已归档运行源码除本轮 `persistence/sqlite.ts` 和 `execution/queries.ts` 外保持原字节；新增 `restore-quarantine.ts`。前者仅在可写打开前阻止已标记快照，连续原库原业务算法不变；后者仅将异步读取期间正常 revision 变化分类为 uncertain，保留鉴权/来源/权威门禁，已补确定性 Run/Action 读竞争及源授权/分页回归。因此 T23 的派发/资格/原身份/外部效果结论仍适用，不能表述成新版本重新跑过双机矩阵。

P4 对更早实现的主要影响是持久表示、来源发布/读者、完整响应与私有节点能力；下列依赖这些路径的行均补引 P4/T21–T23 的后续证据。未受影响的门禁/预算/同事务条件按源码复查继承其原判据；没有用同名测试文件或总通过数代替分支核对。

## 五模块与公共入口核对

| 模块/入口 | 真实职责与依赖/运行证明 |
| --- | --- |
| [Message](../../harness/src/message/index.ts) | `server/client/auth/node-protocol` 实际处理网络、绑定、授权和分片；bootstrap 注入 Execution/Capacity 处理器，不反向 import 它们；T21/T23 真实 SDK 收发 |
| [Execution](../../harness/src/execution/index.ts) | submit/run/action/reports/cancel/recheck/resolve/adopt-version 组合权威用例；私有 Core 桥在协调端；P2–P4/T22 的提交集合与恢复证明 |
| [Capacity](../../harness/src/capacity/index.ts) | coordinator 纯作业/登记，node 固定定义/策略、Binding、execute/reconcile、spool；产出报告，权威采用由 Execution 组织；T21–T23 节点与独立效果证明 |
| [Persistence](../../harness/src/persistence/index.ts) | WAL/FULL、迁移、短事务、资格/取消条件、分块值/引用、来源读取；只依赖 contract，不反向依赖业务；T22 原身份与 T24 一致快照/隔离证明 |
| [Self-Evolution](../../harness/src/evolution/index.ts) | 目录/在线位置、持久指针读取；Execution adopt 用例作指针 CAS、依据和回退，不修改在途固定 Ref；T18/T21 版本实测。自动优化未实现，上下文/记忆仍是未来 Capacity 扩展 |
| [公共 facade](../../harness/src/index.ts) | 选择性类型、HarnessError、connectHarness；package exports 只有 `.`。T21 独立消费者不含目标代码/worker 凭证；可信 bootstrap/运维脚本保持私有。T24 [架构守卫及非法依赖负对照](reports/t24-evidence-2026-11-05/architecture.txt)通过 |

## V01–V10

以下源码缩写 `M/E/C/P/S` 分别表示 `harness/src/` 下的 message、execution、capacity、persistence、evolution；`test/` 表示正式 `harness/test/`。公共方法均经唯一 facade 和真实 SDK，不是 `test/v1`。

| ID/状态 | 必要子断言核对 | 正式实现/公开入口 | 测试、实际判据与证据包；当前适用理由 |
| --- | --- | --- | --- |
| V01 已满足 | 固定域/主体；client 本主体树；admin 管理范围另叠操作/定义/域采用；每次撤权；未激活与真正旧权威均不能成功读取 | M/auth、server、client；E/queries；connect/getInfo/全部查询/管理 | `connection.test.ts`、`coordinator-authority.test.ts`；T03 复审＋T22 复审直接正式端口暂停激活，得到 uncertain，真旧端点仍 fenced；T24 再验配置/监听/失权四分支和域重置绑定。授权未放宽 |
| V02 已满足 | 重复键/未知信封/溢出/非有限/越界/非零下溢拒绝；对象键序无关、数组有序、-0=0 | contract/json、validation；P/canonical-value；公开 RPC/SDK 边界 | `public-contract.test.ts`、`json-stream/chunks/string-scanning.test.ts`；P0 原始语料＋P4 canonical v2/分片读写兼容。后续改为分块计量未替换数值或规范化语义 |
| V03 已满足 | 重复 Ref/活跃 nodeID/启动后登记拒绝；纯校验零业务调用；job/assignment/代次/incarnation/内容/期限绑定；停止竞争不得复活 | C/node、coordinator；createNode/register/start/stop | `nodes.test.ts`、`node-receiver.test.ts`、`node-config-limits.test.ts`、`t19-stop-races.test.ts`；T04 复审校验调用数，T19 原领取/新分配及 quiesce 原子门禁；P4 策略来源回归保留绑定 |
| V04 已满足 | submit/cancel/resume/recheck/resolve/adopt 六类原回执；同主体跨操作异内容冲突；跨主体不串；权限先于回放，回放不重新判 revision | E/submit、cancel、management、recheck、resolve、adopt-version；六变更＋getCommand | T05、T12、T15、T18 对应测试/报告分支，T21 journal 保存每类完整原键与回执；P4 管理来源、T21 优化重放辅助函数均复核原请求；不是用 submit 一项代替六类 |
| V05 已满足 | 根校验无 Run；已知缺节点预算内 pending；到期持久拒绝含 retryAfter；非法输入；拒绝原键不复活；unknown 不冒充 rejected | E/submit、C/coordinator、P/submit-input；submit/getCommand/getRunByRequestKey | `submit*.test.ts`；T05 复审的撤权/接管/预算，T22 S1/S7 原 deadline 改派并强杀；P4 根输入来源＋T23 policy 缺版本。pending/null 不作未执行证明 |
| V06 已满足 | 多步/批量正确关联；start/resume/frame/count/证据同事务；同 frame 重算不扣；未提交不消费；非法决策仅阻塞 | E/run、P/frame-input、frame-assignment；AgentDriver/submit/getRun | `t06-atomic/core-bridge/reevaluation/blocked.test.ts`、`t11-e2e/resume-unknown.test.ts`；P2/P3，P4 原生来源重开，T22 S1 active/S4 后续 frame 身份和独立回执；Core 算法未改 |
| V07 已满足 | 重复 key/无效准备/冲突/预算整批零接管；候选持久且放槽；超期保 frame/facts；resume 同候选新轮、不新 frame/扣数 | E/run、management；P/sqlite fact/frame 条件；Driver/管理 resume | `t08-admission/atomic/fault/slots.test.ts`、`t11-timeout.test.ts`、`t15-resume.test.ts`；T08 真 Action 插入移出事务的负对照、T11 真 frameFactSnapshot 去除检出晚事实消费；P3/P4 后续源提交证明＋T23 policy 显式 resume |
| V08 已满足 | timeout 保部分 facts/pending；求值期间新事实不混入；新 wait 覆盖 pending；results/timeout 唯一 winner；期限固定 | E/run、reports；P/frame-input、fact-history；Driver Wake | `t11-timeout/winner-race/restart.test.ts`；P2 屏障与两提供方回执；P4 wake/initial-wake 来源、T22 S4 原 waitID/deadline/继续点重启唯一推进；非实时硬期限 |
| V09 已满足 | 内部与公开 adopt 指针 CAS 重准备；改派/切指针/重启不延首轮期限；旧 Action 重提固定原请求 | E/run、adopt-version；C/coordinator；S/directory；adopt/dispatch | `t08-pointer/deadline.test.ts`、T18 公开切换/重提/重启场景；P4 策略兼容、T21 在途 v1/默认 v2/回退；T22 S7 和 T23 policy 保原 deadline。来源压缩不改 CAS |
| V10 已满足 | caller 无目标代码仍准备；绑定命令/frame/主体/完整内容；缺固定版/策略预算内不跳校验；root/operator 超期拒绝、dispatch 阻塞；短改派不续总期限 | C/coordinator、node；E/submit/run/resolve/remote-completion | T04/T05/T08/T15 的阶段各分支；P4 operator/输出作业来源；T21 隔离安装；T23 transport/policy 的独立装配、原轮次/旧分配、窗口外部零收件和真实领取屏障。共享协调域，无跨域联邦 |

## V11–V20

| ID/状态 | 必要子断言核对 | 正式实现/公开入口 | 测试、实际判据与证据包；当前适用理由 |
| --- | --- | --- | --- |
| V11 已满足 | rewrite 后重校验授权，key/kind 不可改；固定策略缺失在相应阶段等待/阻塞；当前权限只能收紧；不承诺检测同 Ref 所有代码差异 | C/node、coordinator；P/preparation-values、policy-values；Policy/register | `t08-admission/revocation.test.ts`、`t09-managed.test.ts`、`t13-fixed-policy.test.ts`；T13 修复含 await 后门禁，P4 策略来源/相邻兼容，T21 trim 后 private 拒绝与提供方零新增；T23 缺固定策略不执行 |
| V12 已满足 | 授权/依赖等待后取消/失权不能 execute；reconcile await 的 retryable 仍检查资格；已在途效果另保留 | C/node；E/action/lease；Capacity/Policy 回调 | `t09-managed/late-effect.test.ts`、`t12-cancellation-guard.test.ts`、T16 相关 await 竞争；T22 support 与取消检查点、T23 有效/过期分区独立外部请求。未派发零收件，已派发允许迟到，两类不混 |
| V13 已满足 | checkpoint 持久确认才返回；同 Context 并发忙；丢响应查原保存；旧资格不覆盖；progress 非持久 | C/node；E/action；P/checkpoint-value；saveCheckpoint/getAction | `t09-checkpoint.test.ts`、`t16-noncore-effects.test.ts`；P4 检查点 14 个定向身份/来源/故障分支；T22 cancel-checkpoint 原回执缺失且取消后不重投。继续保留原操作，不用新键绕未知 |
| V14 已满足 | Core 仅协调端；live unknown 按原证据 resolve；同 active frame 换代不人为迁移；稳定无在途/unknown 可回收；私有冷桥保公共入口；关键原子性/unknown 负对照 | E/run 与私有 Core adapter；P/sqlite/frame；公共 Driver 不得句柄 | T06/T07/T11，T16 live/bridge/host/competition 及隔离变异，原 Core 76 项在 T22 已实际重跑；T08/T11 原子性负对照补事实边界。T22 S1/S4 冷桥原 frame；P4 来源恢复证明。T24 未改 Core/迁移集合 |
| V15 已满足 | 双恢复者仅一有效提交；Run/Action 独立；原 claimRequestID/incarnation/参数/Attempt 回放；过期/改参拒绝；非对称旧效果不改权威；等待放槽 | E/lease/action/run；C/coordinator/node；内部 claim/renew | `t07-lease/driver-http/lease-clock.test.ts`，T16 完整 Engine 竞争、T19 生命周期；T22 真移除 leases.guard 检出旧写；T23 partition-valid/expired 真实两主机提供方与新权威联合核对。T24 打开门禁不改 lease 算法 |
| V16 已满足 | 接管后派发前崩溃保 Action；intent 后可能耗名额但计数不证明效果；报告提交后不再 execute | E/action/reports/run；P/sqlite；Capacity execute | T16 COMMIT 前后与进程效果，T22 S1 accepted/S2 before/after-intent/S4 report-before-followup；提供方独立记录＋原身份。T24 备份后效果进一步证明“旧库无 intent”不等于未执行；本轮不重跑强杀 |
| V17 已满足 | 部分多操作后真实终止；可靠资源身份/内容＋旧写者停止才补剩余；冲突/不可达保持暂停 | C/node；E/action-effect；Capacity reconcile | `t16-effect-process.test.ts`、独立资源夹具；T16 files 第一项 writeID 保留，仅补 two/three；T22 partial-resources 复验冲突/查询不可达及原资源证据。提供方/资源独立于 Harness 库，进程强杀不冒充断电 |
| V18 已满足 | 外部成功但报告未落库，真实幂等复用；不透明暂停；404/AbortError 不授权重试；错误重试负对照检出 | E/action-effect/reports；C/node；execute/reconcile | T16 独立构建两种错误策略变异确实 AssertionError；T22 S3 幂等 2 请求/1 效果、opaque 1/1 暂停、spooled 原报告；区分首次完整 spool 保存前后。T23 独立回执补网络路径，不推广任意工具恰好一次 |
| V19 已满足 | execute/reconcile/operator/remote 统一保原无效成功观察并条件合成失败；operator 纯验证不业务调用、pending/到期拒绝且命令保报告；副作用报告超期保留不重 execute | E/reports/resolve/trusted-report-sources；C 输出纯作业；resolve/getAction | `t10-reports-http/pending-report.test.ts`、`t15-resolve-http/service.test.ts`；P3 管理表，P4 operator/legacy/固定输出来源，T21 有据补录；remote 复用原子子 Run 完成验证，非节点“已校验”自报 |
| V20 已满足 | 非法/非 JSON 有限诊断；伪造拒绝；旧错误不能阻当前 owner；旧成功仅观察、不通知/推进；同源去重/冲突不覆盖 | E/reports/action/trusted-report-sources；C/node；getAction/history | `t10-late-report/reports-http/execute-dedupe-negative.test.ts`，T22 去重负对照真移除约束/回执后 2≠1；P4 失权/撤权保观察修复，T23 transport 与过期旧报告 acceptedAsOutcome=false、无新增 Fact/frame。本轮查询分类不改变结果采用 |

## V21–V30

| ID/状态 | 必要子断言核对 | 正式实现/公开入口 | 测试、实际判据与证据包；当前适用理由 |
| --- | --- | --- | --- |
| V21 已满足 | execute、三种 reconcile、operator 各指标持久；同源不重复；业务值/Fact 独立；回调可丢失且异常不改业务；缺样本非零 | E/reports/queries；C/node；Report/getAction/getHistory/onMetric | T10/T17 metrics 分支、P4 指标/迟到/回调精确复核；T21 字符串输出、provider.lookups、operator.receipt_checks 分开，独立提供方回执；T24 再保存公开 observation/history/measurement 与独立效果。不以实时日志代权威 |
| V22 已满足 | complete 先保终态、cancel 先拒旧决策；未开始/等待/blocked/缺版/超 frame 预算都能取消 | E/cancel/run；P/cancellation；requestCancel | `t12-*.test.ts` 的竞争/预算/控制路径，P2/P3；T22 S4 完成先、S5 取消先强杀恢复；T24 create 失败仍可取消收尾。取消不用业务 Driver/固定版在线 |
| V23 已满足 | 结果先不覆；取消先成功仅观察；终态未知默认扫描零 reconcile；显式核对/补录不 execute、settledAt 不变 | E/recheck/resolve/action-effect/reports；recheckAction/resolveAction | T12/T15/T16，T22 S3 opaque 与复审取消后真实 actionAvailable 领取屏障；T23 cancel-late 实际空领取；T21 取消后提供方回执补录。只核对有独立 mode，不拿“没看到”作禁派发证明 |
| V24 已满足 | 事务内统一 effectiveCancellation；祖先未落本地仍首因；派发/checkpoint/业务门禁有效，观察/清理/核对可用；真实绕门禁负对照 | P/cancellation/sqlite；E/cancel/action/run；requestCancel/saveCheckpoint | `t12-cancellation-guard.test.ts`、`t14-ancestor-gates.test.ts`；T22 negative 从真实 intent 批次移除取消 guard，baseline 拒绝而变异 1≠0；support/cancel-checkpoint 和合法迟到观察/显式核对继续通过；P4 取消大值来源不改首因 |
| V25 已满足 | complete 留剩余动作持久清理；中间子 Run 已完成也继续其后代清理；崩溃后无遗留/替代任务 | E/cancel/run/remote-completion；P 子关系与待办；complete | `t14-deep-cancellation/cleanup-process.test.ts`；P3 三层树原身份/外部回执；T22 S5 deep-cleanup 强杀一部分已提交清理后续原树，3 Run/4 Action/2 links 不变且无新增请求。未改清理算法 |
| V26 已满足 | 父 dispatch/唯一子 Run 同提交；取消后延迟领取无业务/替代子 Run；迟到子结果只观察；blocked 可沿 remoteRunID 定位 | E/run/remote-completion/cancel；C/coordinator；Agent Action/getRun | T13 atomic/child boundaries，T14 延迟领取；T23 cancel-before-claim 与 cancel-late 的目标 PID/真实领取/提供方记录，transport 唯一映射跨重投/重启；Agent Action 不伪造 Capacity Attempt |
| V27 已满足 | recheck-only 排队/mode 可查；崩溃恢复不 execute；retryable 仅建议；同键不再排队；unresolved 保原因 | E/recheck/action；C/node；recheckAction/getAction/history | `t15-recheck/process.test.ts`、T16；T22 S6 双进程终止后仍原 mode、executionCount=1、无新增 execute；opaque 分支另验取消后显式核对。生产代码未修改该流程 |
| V28 已满足 | 管理权限/回执/revision/适用状态表；取消后 settle 不 retry；Agent Action 禁核对；准备 resume 同候选/新轮次、不改 frame/Agent/预算；其他暂阻原输入重查 | E/management/resolve/recheck；resume/recheck/resolve | T15 resume/resolve-service/http、P3 三项修复/管理表；P4 管理 evidence/large operator/legacy；T21 核对依据/同键回放；T23 policy 装回仍 blocked，显式 resume 才推进。没有把文字依据自动当外部安全证明 |
| V29 已满足 | 深度、根总 Action、每 Action 执行次数、每 Run maxFrames 分别生效；同 frame 不扣；空动作/零超时/重等有界；超限仍取消/核对 | E/run/action/management；P 原子预算；RunLimits | `t11-budget.test.ts`、`t12-cancel-budget.test.ts`、`t13-budget-concurrency.test.ts`、T15 预算耗尽核对；P2/P3，P4 frame 限额/原候选恢复，T22 原 frameCount。未增加可改在途限制的 API |
| V30 已满足 | 空默认/未知 Ref/离线旧版采用；在途固定；缺旧实现明确阻塞；重启保指针；同 Ref 语义一致属部署，无万能 digest 复核 | S/queries/directory；E/adopt-version；getVersion/adoptVersion | T18 各表分支、CAS 负对照；P4 pointer/evidence/source 重开，T21 两实现固定 v1、probe v2、采用与回退及独立旧回执仍存在；不宣传自动优化/自动状态迁移 |

## V31–V40

| ID/状态 | 必要子断言核对 | 正式实现/公开入口 | 测试、实际判据与证据包；当前适用理由 |
| --- | --- | --- | --- |
| V31 已满足 | Action 创建高水位/键集成员固定、字段当前页值；history 序列高水位；cursor 绑主体/条件/域且重新授权；不写查询快照 | E/queries；P 来源读者；listActions/getHistory | T17 页面/签名变异，P4 逐条 Run 历史定义权限与分片授权；T24 [相关查询回归](reports/t24-evidence-2026-11-05/query-regression.txt)重验分页/字节及源授权，新增 [读竞争](reports/t24-evidence-2026-11-05/query-race.txt) 2/2。正常 revision 改变报 uncertain，没放宽 cursor/来源检查 |
| V32 已满足 | drain 超时仍续期但不领；重复停止；interrupt 不退回 drain/停止续期；close 合并剩余且不取消 Run；外部仍可能活 | C/node、lease-clock；C/coordinator quiesce；stop/Session.close | T19 lifecycle/stop-races/pending-claim/quiesce-retry 与独立外部两笔效果；真实移除 quiesce 两道门禁和回执缺失守卫的隔离变异检出；T24 节点 drain/close 报告实测，手册保留 stopped=false 路径，无物理停止承诺 |
| V33 已满足 | Invoke/Accepted/Result/Cancel/Query 为同库事务/持久逻辑；网络重投不重复子映射/观察/推进；公开方不能伪造；去重负对照 | E/run/remote-completion；M/server/client；P child links/facts | T13/T14 原子子关系、T22 报告去重变异；T23 transport 跨两主机真实重复/丢确认、1 remote link、2 observations/2 Facts/4 frames 与客户端伪造拒绝。没有把内部操作直接导出 SDK |
| V34 已满足 | 请求/单值/Report/frame/响应/页大小分别限额；提前拒绝或运行中有限诊断暂停；不部分提交/删事实/丢历史可查性；旧节点/原生字符串限制说清 | contract/validation/json；M 分片；E/run/reports/queries；P/value/projection | T20 早期缺口由 P4 收尾矩阵与相关红绿证据补齐：实际超限报告、frame 保 facts、降限完整读取、合法迟到观察/原请求来源/旧节点拒绝；公开仍原生 Json。T24 文档同步支持通道，未以未启用 v4 成绩替代普通正式路径 |
| V35 已满足 | execute/reconcile 每阶段新 create；create 失败未派发；dispose 失败只诊断；凭证不进 config/继续点/错误日志 | C/node Binding/Capacity；M/auth；公开 registerCapacity | T09 managed/reconcile/retryable 的阶段 create/dispose 轨迹与独立服务；T21 分进程环境注入；T24 3 个随机专用秘密用于认证/依赖及 create/dispose 抛错，扫描 [45 个专属产物](reports/t24-evidence-2026-11-05/secret-scan.json)零命中，含 DB/WAL/spool/公开记录；额外宿主 marker 检查零命中。不声称自动识别业务任意字符串秘密 |
| V36 已满足 | 独立消费者仅公开 SDK 提交/查/取消/核对/换测试实现；示例真实运行，无内部记录类型或目标代码混入 caller | facade/index；Session/client/admin/createNode | T01/06 consumer 编译与真实连接；T21 两个新隔离安装项目、四条运行路径、独立效果；T23 caller 仅 SDK、无目标代码。T24 构建/项目/消费者类型复核，示例辅助函数用 T21 优化补充，未重新执行全示例矩阵 |
| V37 已满足 | 持久边界强杀/长等待；改派/重启准备期限不重置；短断连原资格可核验，过期/撤权不可复活；无重启宽限；恢复原身份 | P/sqlite；E/run/action/lease；C/node | T22 17 场景及 readiness 复审、原 Core；T23 有效/过期真实网络/同库重启，旧新 PID/原 Attempt/外部回执。T24 只复用连续历史 A 保证，B 快照回退明确门禁；未将强杀当断电 |
| V38 已满足 | 两主机独立代码/进程、无共享库、固定策略齐备；非对称分区有效与过期/重启重连保原身份；效果独立核验 | M/C/E/P 正式网络装配；公开 SDK | T23 七场景、部署清单/包摘要/主机 PID/provider SQLite；复审离线逐文件核对原上传包且本机代理取消补测。源码影响按本页分析继承此有限证据；本轮未部署远端，不能称新版双机重验 |
| V39 已满足 | 初始化/升级/重启、一致备份、回退阻调度、新域重置、安全配置、容量可复核；配置/监听不夺权，claim unknown 不降 epoch，deferred 可写迁移 | P/sqlite/migrations/restore-quarantine；bootstrap；可信 domain-ops/coordinator | [T24 流程](reports/t24-evidence-2026-11-05/operations.txt)、[快照启动屏障](reports/t24-evidence-2026-11-05/restore-barrier.json)、[新域屏障](reports/t24-evidence-2026-11-05/reset-barrier.json)、[宿主/备份工具](reports/t24-evidence-2026-11-05/tooling.txt)、[容量](reports/t24-evidence-2026-11-05/capacity.json)、[权威四分支](reports/t24-evidence-2026-11-05/authority.txt)。55→56 真迁移，v1 预 epoch 库备份；旧快照无 intent 而外部已有 8 效果，所有写启动先拒绝；备份外标记/宿主隔离是受信任边界 |
| V40 已满足 | code/disposition 区分确定拒绝/可能提交；admin 范围不透别人命令/cursor；越权零观察；超期 rejected+retryAfter 与 unknown 不混 | contract/errors/validation；M/server/client/auth；E queries/submit/reports | P0/T03/T05，T10/T15 来源授权，T21 真实错误/uncertain；T22/T23 提交丢响应回原身份，超期关闭旧分配；T24 新读竞争报 uncertain、旧 Session/节点绑定拒绝与启动快照宿主门禁。变更确定回执不被事后 fencing 改报 rejected |

## 命令、独立性与当前限制

表中测试名均指正式目录；原执行命令/退出码/日志见各证据包。需要定向复现时，从 package 执行 `node --import tsx --test --test-concurrency=1 harness/test/<该文件>.test.ts`；这是复现说明，不代表本轮执行了这些历史全集。T24 实际命令和分次范围见 [报告](reports/t24-2026-11-05.md)，入口为 `harness/scripts/verify-t24.mjs`，不会调用 npm run check/全量 Harness/Core/T22/T23。

权威 `outcome`、观察 `latestObservation/acceptedAsOutcome`、持久 `measurements` 和实时回调分别核对；提供方自有请求/效果/资源是独立判据，Harness 的 executionCount 和 succeeded 文本不是外部证明。恢复对照原请求键、Run/Action/Attempt/frame/命令或旧新 PID，不以新任务替代原任务。

关键负对照是实际破坏保护并捕获原判据失败：T08 原子 Action 插入、T11 固定事实 guard、T22 lease/cancellation/dedupe、T16 无依据重试、T17 cursor、T19 stop 门禁。它们都在隔离实例/副本执行，未交付故障开关，也不把加载/编译错误计作检出。本轮不重新跑这些变异全集。

没有缺失的首版必需分支被改写为未来工作；未验证的范围仍明确：整机断电、任意灾难零丢失、无停机高可用、任意外部效果恰好一次、任意旧节点混部、超宿主原生字符串/对象表示、生产 v4 上线资格及大规模吞吐。它们不由本页的“已满足”推出。回退快照保持离线隔离，不能自动恢复调度；重置是新域，不是撤销旧效果。公共契约正式审阅/SDK 发布是另一步，不自动发生。
