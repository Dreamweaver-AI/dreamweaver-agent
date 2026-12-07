# P4 策略来源、输出校验与查询出口复核

本报告记录本轮策略配置与输出校验修复，以及有限的 T17/T20 复核。工作基于已有未提交工作区，全部改动限于 `package/`；未提交或推送。它不替代本轮主报告、最终类型检查或阶段出口裁定，也不沿用旧报告的测试成绩。

## 有限路径矩阵

| 字段／入口 | 权威来源、写入与发布 | 读取／查询 | 取消、恢复与重投身份 | 兼容与当前状态 |
| --- | --- | --- | --- | --- |
| 节点所选 Policy.config | `node-policies` 分块值；`node.registered` 同事务发布、写入 `node_sessions.configuration_json` 并删除暂存登记 | 配置行和原回执保留来源及 Ref 元数据；`readNodeConfiguration` 校验注册主体、节点、incarnation、原注册回执、发布状态和内容 | 同注册身份比较完整规范内容；并发采用胜出来源。失败标记 abandoned，旧 epoch 或明确失败暂存经现有 ValueStore 回收 | 小值、旧内联注册双读；并发回放、异内容冲突、发布前失败与回收已有新测试 |
| dispatch preparation 固定策略 | `policies_json` 引用上述原注册来源；候选回执不复制配置 | `readPreparationPolicies` 还原；rewrite 证据先比较已提交来源与 Ref 元数据 | 原 frame、round、generation、固定 Ref 及原作业证据保持；过期恢复重建 rewrite 作业保留 policySource | 旧数组继续读取；新记录没有批量历史重写 |
| 固定 Action.policies | `actions.request_json.policySource` 复用原注册来源，保留固定 Ref 元数据 | 固定请求／Action／历史读者恢复完整原生策略配置；领取回执复用已存固定请求 | 原 Action、Run、Attempt、租约、固定版本与 Core suspend 证据继续检查；取消不删除来源 | v55 扩展原 Action claim source 守卫，允许策略来源和检查点来源；旧请求格式保持 |
| rewrite/admission/report-output 策略配置 | 私有校验 context.policySource；context 与 prepared 的策略字段仅保留 Ref 元数据 | 节点用既有 `readValidationValue` 的 `source:"policy"` 逐片读取，插件收到原生完整 config | 每片验证原校验作业、分配、期限、worker／主体权限，以及来源属于固定 preparation／Action；摘要仅用于内容核对 | 已持久旧作业沿原形状比较，不能在恢复时强制改成新格式 |
| report-output prepared.input/config | 复用已发布 `actions.request_json.valueSource`；普通报告及人工补录的校验作业保留 actionRequestSource | 节点用 `source:"action"` 逐片恢复 input/config，然后使用既定统一输出接纳规则 | 来源绑定原 Action 固定请求及原 Core suspend 发布证据；原校验作业仍决定读取资格；迟到观察与业务接纳继续分别裁定 | 旧 pending 校验作业保持内联／别名形式。新路径不另建上传协议或复制第二份值 |
| Agent output 校验 config | `runConfigSource` 复用根 submit 或父 Action 已发布的原 `{input,config}`；不创建第二个值 | 节点用既有 `readValidationValue(source:"run-config")` 恢复私有 payload.config；validateOutput 保持单个原生 value 参数 | 原 output round/job、run/frame、主体及固定 Agent 都核验；根来源依赖原 submit 命令／发布证明，子来源依赖 parent Action link／固定请求／Core 发布证明 | 没有 marker 的旧 pending 作业维持原形，旧内联来源保持原读取方式；未新增 schema 或上传协议 |
| 普通校验 conclusion／rewritten | v56 由同轮实现复用 ValueStore，来源绑定 job、round、assignment、worker 与原 validation.reported | 本次只读追踪确认 submit、run、preparation、dispatch、report、resolve 及 remote completion 证据使用 conclusion reader | 原分配身份、完整内容比较、发布与校验结果同事务；具体故障结果见主报告及该实现的验证记录 | 本次发现的 report/resolve 原始解码与 remote 原生／引用文本比较已由对应实现修复；不把该历史缺陷重复列作待办 |

`policySourceSteps` 供同步证据读者和异步固定请求读者共享；后者按块让出事件循环并复查协调权。dispatch 等待 rewrite、admission 或 finalization 时，先检查作业与指针元数据，避免每轮重建相同大配置。节点执行策略去重使用增量内容摘要，避免把完整配置编码成一条标识字符串。

来源读取必须同时有原提交绑定和有效读取资格。已暂存或 sealed 均不代表业务保存成功；已发布来源不会由未采用暂存的回收流程删除。新增内部来源格式不改变公开 Json、AgentDriver、Capacity 或 Policy 回调的原生值语义。

## 实际执行的有限验证

| 记录 | 实际结果与覆盖 |
| --- | --- |
| [策略来源](p4-close-policy-focused-2026-11-02.txt) | 2/2。两份 30 KB 配置、64 KiB 测试编码阈值、8 KiB 响应预算；rewrite/admission/execution/output、完整 Action/历史、降低 maxValueBytes 后重开查询；并发同身份、异内容、发布前失败 GC、来源缺失和分块损坏 |
| [策略相邻兼容](p4-close-policy-compatibility-2026-11-02.txt) | 13/13。Policy config 单值边界与降限原回执、准备期间默认指针变化、固定与执行节点策略及取消／到期／撤权 |
| [输出校验固定请求来源](p4-close-output-request-source-2026-11-02.txt) | 1/1。复用既有 90 KB input＋20 KB config 场景；Core suspend 确认丢失、后续 frame 同键复用、完整查询及重开；新增断言：output 校验作业小于 8 KiB，来源精确指向原固定请求，数据槽位不重复内联 |
| [Agent output config 来源](p4-close-agent-output-config-focused-2026-11-02.txt) | 精确 normal 一项 1/1。根 config 改为 80 KB，Agent 业务输出为该原生对象，validateOutput 深相等验证；64 KiB 存储测试编码阈值下 output job 小于 8 KiB、仍只有一个 submit-input 清单，原 Core 确认丢失恢复与重开查询保留。此前 [单项复现](p4-close-agent-output-config-red-2026-11-02.txt) 明确暴露 run.candidate 编译前编码失败；修复后 [构建](p4-close-agent-output-config-build-2026-11-02.txt) 通过 |
| [出口复核首轮](p4-close-exit-focused-2026-11-02.txt) | 16 项中 15 项通过；唯一失败为初始 frame 测试未等待 Driver 实际执行的竞态，日志保留 |
| [初始 frame 受影响单项重跑](p4-close-exit-rerun-2026-11-02.txt) | 1/1。修复测试等待后，512 B 接受／513 B 拒绝，拒绝无额外 Run/frame，重开回放原拒绝 |
| [观察与迟到](p4-close-observation-focused-2026-11-02.txt) | 2/2。实时 progress/metric 回调抛错仍正常提交结果与检查点，临时 marker 不入持久业务记录；旧 Attempt 迟到不改原终态、settledAt 或 outcomeObservationID，原核对无样本与迟到有样本分别保留 |
| [指标重投去重](p4-close-measurement-dedupe-2026-11-02.txt) | 精确名称筛选 1/1，仅 success 场景。报告重投、错误主体、伪造来源及不同 evidence 后，原观察／指标行／事实／效果均保持单份，公开历史保留原关联身份 |
| [构建](p4-close-build-2026-11-02.txt) | 本子任务最近一次 `npm run build` 通过；完整最终 typecheck 由主任务统一执行，不将此构建等同于最终类型验收 |

测试仅使用同机 HTTP、SQLite、服务重开、故障注入与夹具效果计数。其中独立效果夹具有自己的提供方记录，但不构成双机、断电或长时间压力验收。源代码还在同轮并行收尾，最终统一回归及其结果以主报告为准。

两项观察用例最初在并行编辑期间因 submit 的 async 接线未完成而无法加载；修正后只重跑这两项，通过 2/2。[失败摘录](p4-close-observation-load-failure-2026-11-02.txt)明确注明不是完整原始日志；出口首轮及其竞态的原始失败日志仍保留。

## T17 条款逐项判据

| 条款 | 静态判据 | 本轮实际证据与界限 |
| --- | --- | --- |
| 无查询快照写放大 | `createQueryAccess` 查询不写业务快照；分页使用不可变创建／历史序号和无状态 HMAC cursor | 首轮 T17 pagination 测试核对表集合未变、history 仅增加夹具显式插入的一条记录 |
| 翻页固定成员，字段取当前值 | `creation_sequence <= high`、位置键集条件；每页重读 Action 当前值 | 首轮测试在页间新增 Action／历史并更新旧 Action；原 cursor 只返回原集合及更新字段，新查询取得新增成员 |
| 游标主体、条件、高水位及当前权限 | HMAC 绑定 domain、principal、method、conditions、high、position；secret 持久；逐页和逐片重新授权 | 首轮三项 T17 用例覆盖伪造、跨主体／域、撤权、原与改写后目标 Ref、片段撤权和协调服务重开 |
| 迟到不改完成时间 | report 接纳要求当前资格且尚无 outcome；仅 accepted 分支设置 settledAt，观察仍独立提交 | 新执行的 t10-late-report 核对原终态、settledAt、outcomeObservationID 不变，两个观察与各自样本完整保留 |
| 重投不重复持久指标 | report operation 身份与处理状态 CAS；观察及样本共同提交；样本主键为 `(observation_id, ordinal)`，不可变 | 新增精确筛选 t10 success 一项，重投与冲突后 observation 与 action_measurements 均为 1，facts 与提供方请求／效果也为 1 |
| 缺样本不当零 | 仅循环报告实际 measurements 写入；空数组无样本行，没有补零聚合 | 迟到用例明确核对原 reconcile 的 measurements 为 `[]`，迟到 execute 才有自己的样本 |
| 宿主观察回调异常不改结果 | `reportProgress`／`reportMetric` 捕获宿主回调异常，不进入业务接纳或 durable measurements | 新执行 t09-observer-callbacks：两个回调都抛错，业务输出、检查点和一次效果保持，临时 marker 不持久 |

本轮查询再复核：`getCommand` 先授权原命令，再异步还原适用结果，随后复核主体、权限、协调权和原行身份。冻结命令片段使用小 descriptor，每片重新核对原命令及权限，避免每片重复读取业务来源。`recheckAction` 的部分旧历史恢复仍保留原同步内部读取边界；这不提供事件循环延迟的硬上界。新增 descriptor 的专用实测由主报告记录，本子报告没有替其预填成绩。

## T20 证据边界

| 验收要求 | 本子任务实测 | 本次静态复核／未执行范围 |
| --- | --- | --- |
| 接管前超限无部分写入 | 初始 frame 的 UTF-8 等限／超限、Policy config SDK 与原始节点登记边界 | 不扩展为所有配置组合或压力矩阵 |
| 运行中报告超限诊断后不重 execute | 首报传输／序列化失败保留原来源、一次效果与重投身份 | 真正业务 Report 越 maxValueBytes 的诊断路径在此仅静态追踪：诊断／blocked 与回执原子保存；仅 reconcile 的显式 retryable 分支能建立重执行依据。对应新的运行结果应归集主报告 |
| frame 超限不丢事实、不部分推进 | 初始 frame 拒绝不增加 Run/frame | 对运行中唤醒 frame，检查大小在 Core.resume、新 frame、frame_facts／事实消费写入前；超限只 block 并保留 wait/facts。此条本子任务未新增运行中事实超限实测 |
| 降低限制后历史合法值完整可查 | 大策略配置降低 maxValueBytes 后重开，getAction／action.accepted history 完整；8 KiB 传输分片不截断 | 启动兼容扫描根据来源与原回执保留既有预算；其本轮新增的 command/checkpoint/continuation 场景由主报告归集 |
| 缺失／损坏来源不得 null 或伪成功 | report 来源 reader、Policy 来源缺失／分块损坏均明确失败 | 新来源读者要求 manifest、原发布回执及对象／版本关联；不以摘要代替授权 |
| 节点升级明确 | 首轮四项节点升级测试覆盖旧节点 register／claim 拒绝、重开既有 session 拒绝及原 claim 身份 | 受控同步升级，不承诺任意旧 SDK 混部；最终新增 capability 字符串和对应测试以主报告为准 |

生产 v4 仍是 `testOnly` 显式装配门禁。本报告不因普通引用路径或几个测试通过而开启它，也不把其开关当作公开原生值语义的变化。其最终启用资格需由主报告结合全部路径与资格检查的证据判断。

## A／B／C／D 分类

- **A，本轮代码缺陷**：本子任务发现并修复的策略重复内联、output 校验复制固定 input/config、逐片重复配置来源和轮询重复物化已完成。v56 复核发现的三个 conclusion 读者也已由对应实现接入统一 reader；最终未解决 A 项只能由主报告按最后代码列出，不能将尚未修复路径归入 P5。
- **B，代码完成但本子报告缺专项新证据**：实际 Report 越值限的诊断后不重 execute；运行中 frame 字节超限保留事实；最后新增 command descriptor／启动扫描的专项结果。已有静态判据和相邻新证据不等于本子报告亲自执行这些专项；主报告可以归集同轮其他用例补齐。指标重投、迟到和观察回调异常已有本轮三项精确用例，不再列为缺证据。
- **C，契约允许的运行时／部署限制**：公开 Json 保持 JavaScript 原生对象与字符串可表示性；对象物化、同步 SQLite 和部分内部证据读取无硬实时上界；逻辑额度不是物理内存或磁盘预留。节点首次持久报告前崩溃不能推断外部效果未发生；未配置持久 spool 的节点没有跨进程报告恢复保证。新来源格式需要受控升级，旧节点明确拒绝。
- **D，明确属于 P5**：正式双主机分区、断电、长期压力和发布／部署演练。本轮没有启动 P5，未将 P4 实现缺口转移给它，也不以这些演练尚未执行自动阻止已经满足自身出口的 P4。

## 最后回归发现的撤权报告接纳缺陷

主任务最后七文件回归的 50 项中，`T15 recheck admission and current authority: revoke` 未能观察到原核对报告。精确筛选该项后同样失败；[状态诊断](p4-close-recheck-revoke-diagnosis-2026-11-02.txt)显示核对回调已运行一次、Action work 仍为 running，但没有新的 reconcile 报告。[分层探针](p4-close-recheck-revoke-layer-2026-11-02.txt)进一步定位到 `ActionService.recordReport`：原 Attempt 来源已核验，随后当前 recheck 管理资格检查返回确定的 FORBIDDEN；此处只将 EXECUTION_FENCED 视为观察资格，错误地拒收原报告。

最小修复仅调整普通／引用报告、超限诊断及诊断记录中的“当前业务资格”判断：已通过原 worker 和不可变 Attempt 来源认证后，确定的 FORBIDDEN 允许保存观察，不能用于业务接纳；来源认证失败、存储不确定性及其他异常仍拒绝或按原流程处理。没有改管理门禁、租约期限、重试依据、协议或数据库版本。

临时 server-side 探针已移除，保留用例失败时的持久状态诊断。既有 revoke 用例新增断言：只有原 Attempt 的一份 reconcile 报告、authority 为 null、没有业务 Fact；另一个具有 worker 角色但不拥有该来源的主体仍得到 FORBIDDEN，不能增加报告。只重跑 [revoke 与相邻 diagnostic 两项](p4-close-recheck-revoke-focused-2026-11-02.txt)，结果 **2/2**；未重跑整套 50 项。原始最终回归失败日志由主报告保留。
