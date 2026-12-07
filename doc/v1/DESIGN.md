# Harness v1 技术设计

状态：草案，与 [CONTRACT.md](CONTRACT.md) v0.5 一起审阅；当前 private SDK 的实际交付与证据见 [ACCEPTANCE](ACCEPTANCE.md)，候选公共契约仍未冻结。

起草日期：2026-10-26。需求依据为已确认的 [SPEC.md](SPEC.md)，公开函数、参数、字段和错误以 CONTRACT 为准；实施任务及验收见 [TASKS.md](TASKS.md)。若实现发现冲突，应先修订对应文档，不能通过内部实现静默改变公开语义。

首版继续采用五模块结构，运行质量优先。具体上下文、记忆和业务策略留给后续 Capacity 实验；本设计只提供注册、固定版本、受管理执行、持久记录和比较所需的接缝。

纯准备与节点校验的公开等待、超时及重试规范统一引用 CONTRACT §4.4；本文负责说明轮次、作业分配和条件提交的内部机制，不在各用例另立一套超时规则。

<a id="D01"></a>
## D01．模块责任与代码边界

正式源码根目录为 `package/harness/src`；首版随 `@dreamweaver_ai/agent` 分发，通过 `/harness` 提供底层公开 API（P0 阶段包名为 `@dreamweaver/harness`，当时为 private）。五个模块分别对应下列目录；表中内部入口描述后续实现的责任，不声明已有同名函数或可调用运行时。

| 模块 | 源码目录 | 内部入口及责任 | 允许的直接项目依赖 | 实施任务 |
| --- | --- | --- | --- | --- |
| Message Layer | `harness/src/message/` | 网络/RPC 与内部节点通道、认证身份传递、节点寻址和工作请求关联、传输去重与回执；注册或注入内部请求处理器 | `contract`、`persistence` | T03；配合 T04、T13、T19、T23 |
| Execution Engine | `harness/src/execution/` | 接管、推进、查询及管理用例；Run/frame/wait、Action/Attempt、预算、资格、取消、恢复与 Core 生命周期；组合其他模块的结果后提交权威变更 | `contract`、`message`、`capacity`、`persistence`、`evolution`；Core 仅经私有适配器 | T05–T16；T17 查询/管理用例，配合 T19–T20 |
| Capacity Host | `harness/src/capacity/` | 定义/策略登记与装配、纯作业执行、请求准备、最终校验授权、依赖注入及 execute/reconcile；产出报告和校验证据 | `contract`、`persistence`、`evolution` | T04、T08–T10、T15；配合 T21 |
| Persistence | `harness/src/persistence/` | SQLite 连接、迁移、短事务、条件写、唯一约束、提交证据及有界读取；私有 `index.ts` 暴露 `SQLiteStore`/批次类型，迁移在模块内部执行 | `contract` | T02；为后续各任务提供持久基础 |
| Self-Evolution | `harness/src/evolution/` | 持久定义目录的版本查询、默认指针候选/CAS、采用与回退依据；只影响尚未接管请求的版本选择 | `contract`、`persistence` | T18；配合 T08 的候选版本解析 |

表内路径以 `package/` 为基准。当前五模块已具备正式运行实现：Execution 组合 submit/run/action/reports/cancel 等用例与私有 Core 桥，Capacity 执行节点回调，Message 注入处理器，Persistence 保存共同提交集合，Evolution 提供目录与版本指针读取；采用用例由 Execution 组织条件提交。schema 当前为 v56。逐项交付和证据以 [ACCEPTANCE](ACCEPTANCE.md) 为准。`package/test/v1` 继续保留为协议实验，其内部接口不升级为 SDK。

`harness/src/contract/` 集中存放 types、JSON、validation 和 errors，是五模块共用的契约基础，不是第六个业务模块。它只依赖 Node 基础与自身代码，不能反向依赖五模块、Core 或根 facade。`contract/index.ts` 和 `persistence/index.ts` 是 workspace 内部入口，不自动成为包的公共导出。上述依赖均为直接源码依赖，未列出的跨模块 import 不允许；各模块可以使用所需 Node 基础设施，不通过根 `index.ts` 绕过边界互引。

公共 facade 按调用方和宿主职责显式选择符号，不能透传内部入口的全部导出。`harness/src/index.ts` 经 `@dreamweaver_ai/agent/harness` 导出契约类型、`HarnessError` 及真实 `connectHarness`；JSON、校验器和错误工厂留在 `contract/index.ts` 私有入口。Node 等调用方公开实现经 `/harness` 接入，包根入口和 `/model` 分别提供 Agent API 与模型契约。`harness/src/runtime.ts` 通过 `@dreamweaver_ai/agent/runtime` 公开可信宿主的 `startCoordinator`、`StaticAuthentication` 及其配置、生命周期和诊断类型；它委托 `bootstrap.ts` 完成服务启动与处理器注入，不公开测试专用传输开关。模块内部入口、存储接口、认领句柄和 Core 可写适配器不成为公共 SDK。facade 可组合五模块，但不能直接依赖 Core；模块不能反向 import facade，也不把业务推进逻辑放回 facade。

直接依赖方向保持无环。Message 不 import Execution 或 Capacity 的执行实现；其请求处理器由装配方注册/注入，传输或去重成功不裁定 Run/Action 终态。Evolution 读取 Capacity Host 已登记到持久目录的定义元数据，不反向 import Capacity；采用/回退只维护版本指针及依据，不能改在途 Ref、继续点或生命周期。

Capacity 产出执行结果、准备与校验证据，不自行结算 Run/Action。Execution 拥有权威推进与查询/管理用例，通过 Persistence 的短事务批次协调各模块相关数据共同提交；不把用例拆成每个模块各自 commit，也不把 Host、网络或其他业务 callback 放进数据库事务。Persistence 不反向依赖业务模块，不自行决定推进、取消或采用策略。T03 的网络认证与公开接入落在 Message/facade，Engine 已组合基本单项读取并委托 Evolution 读取版本；T04 的登记和纯作业通道由 Message/Capacity 协作，完整分页/历史/指标查询归 T17。

Core 保留在 `package/core`，不改公共 API。Core 依赖集中于 Execution 的私有生命周期适配/恢复桥，其他模块不能直接依赖 Core；句柄和 token 只存在于协调进程。节点不取得 Core token，也不把它当作 Action 资格或业务身份。D02–D12 继续规定部署、提交与恢复语义，内部源码归属和 import 边界以本节为准。

`harness/test/architecture.test.ts` 通过 TypeScript AST 检查正式源码的静态 import/export 和字面量动态 import，按本节白名单验证方向，拒绝正式源码依赖 `test/v1` 或测试目录。检查包含 facade 不直接依赖 Core、模块不回依赖 facade；Core 只能出现在 Execution。非字面量动态加载、注入回调和插件实际行为仍需评审，依赖守卫不构成运行沙箱，也不能证明纯作业没有 I/O。

允许变化的实际接缝包括 Agent/Capacity 定义、依赖工厂、宿主策略、时钟与故障控制。首版持久后端只有 SQLite，不为尚无实现的任意数据库公开通用仓储协议。测试从公共接入面验证运行行为，必要的内部故障点只负责确定中断时刻。

<a id="D02"></a>
## D02．部署拓扑与通信

参考部署采用 TypeScript、Node.js 24、单个协调服务持有 SQLite；执行节点通过网络访问协调服务，不共享数据库文件。Agent 发起方、目标 Agent 和 Capacity 可以位于不同节点。

```mermaid
flowchart LR
  App[宿主应用 / SDK Client] -->|公开 RPC| C[协调服务]
  Admin[获授权的管理方] -->|公开管理 RPC| C
  N1[节点 A：Agent Driver] <-->|内部节点协议| C
  N2[节点 B：Capacity / Agent] <-->|内部节点协议| C
  C --> DB[(SQLite 权威记录)]
  N2 --> E[外部服务 / 文件资源]
```

公开 RPC 使用 CONTRACT §12 的候选 HTTP JSON 绑定。内部节点协议同样通过认证连接传送受限制 JSON，但不属于公共 RPCMap：登记、心跳、工作认领、准备请求与回执、报告、检查点和消息确认分别检查节点身份及工作关联。普通 Client 凭证不能据此获得 Worker 权限；节点也不能提交自己未被分配的结果。

首次握手确定 domainID/principalID。每次操作先验证当前凭证及固定绑定，再做资源授权、请求回执或工作处理。跨节点调用沿用持久保存的有效调用主体与根任务限制；执行节点凭证仅证明执行者身份，不能替换原调用主体以扩大权限。凭证刷新不改变 Session 主体。

注册把定义类型、Ref、所属节点及必要元数据登记到协调域，函数、连接和依赖对象留在节点。持久定义目录与在线节点会话分开；离线表示暂无可执行位置，不表示该版本从未存在。相同 Ref 的行为一致性由部署负责，首版不提供代码分发、远程安装或自动内容校验平台。

节点协议首版采用受控升级，而不承诺任意新旧 SDK 二进制无停机混部：暂停接管与新领取，处理或隔离在途工作，备份数据库及关联内容，再升级协调端、节点和客户端；重新协商版本与能力后恢复领取。不兼容节点必须在领取提交前被识别；已接管工作及遗留报告保留原身份并通过独立恢复或受控核对处理。旧 Agent／Capacity Ref 的业务定义兼容与旧 Harness SDK 的传输协议兼容分别验证。当前分片及报告终结能力不代表尚未实现的 ValueStore 流式能力。

本地注册固定当时的函数引用，并将 Agent、Capacity、Policy 和 DependencyBinding 的方法绑定到原实现对象；Ref 仍单独复制为快照。这样支持读取私有字段的 class 方法，注册后替换原对象的方法也不会改换已登记回调。此绑定不提前运行 advance、execute/reconcile、策略或依赖工厂；T04 仅调用同步输入输出校验。

最小节点先提供纯工作通道：定义登记、节点会话、纯作业分配/回执、去重与 assignment 超期隔离。根输入校验等工作在业务执行器前就可用，不借用尚不存在的 Run/Action 租约；纯回调不运行 execute 或业务编排。

跨 Agent 调用通过共享协调域路由。Invoke/Accepted/Result/Cancel/Query 保留为逻辑语义，首版实现为同一数据库内的条件变更、唯一映射及持久工作记录，不实现协调服务之间的消息收发。父 dispatch 与唯一子 Run 创建共同提交，子 Run 完成与父 Action 的 remote 观察及结果事实共同提交。Accepted 必须对应持久接管，TCP 连接或节点收到工作都不能替代完成结果。首版不做跨独立协调域互联。

<a id="D03"></a>
## D03．持久模型与约束

协调服务使用 Node.js 24 的 `node:sqlite` / `DatabaseSync` 持有数据库连接，启用 WAL、`synchronous=FULL`、外键及有限 busy timeout。写事务短时串行化，采用 `BEGIN IMMEDIATE`；遇到繁忙先退让，不把等待写锁与业务执行混在一起。同步查询使用必要索引、受限条数与字节预算；认领、清理和扫描分批执行并让出事件循环，不能用大查询阻塞续期。事务函数只能做同步数据库操作，不允许网络、插件、模型或依赖工厂调用。首版不增加 PostgreSQL 或通用仓储实现。

### 大值内容与发布的设计决定

大值内容统一由 Persistence 私有 ValueStore 管理，仍属于五模块中的 Persistence。首版优先使用同一个权威 SQLite 数据库内的有界分块表和不可变清单：它让内容引用与业务状态共享事务和一致备份，避免额外协调文件与数据库两套持久提交。单个内容不得成为一个巨型 BLOB 或一条巨型行；SQLite 单值及整行均有独立大小限制。文件方案可在未来评估，但必须同时解决文件持久性、数据库／文件一致备份、孤儿回收和多进程写入者隔离，不能仅凭目录名或旧 epoch 删除。

内容使用编码版本、规范 UTF-8 字节长度、摘要及有序分块标识；小值可内联，大值使用内部引用。新记录与既有内联 JSON 双读，不在启动时转换整库。发布顺序为：有界分块写入并确认持久 → 完整性及内容校验 → 在与业务状态和原回执相同的短事务中条件发布引用。未完成或未发布内容不能成为权威结果；提交不能引用未持久确认的内容。复用和回收需检查实际引用，发布与删除条件提交互斥，回收失败可重试；启动接管时核对已有占用，逻辑配额不等于文件系统物理预留。旧协调者仍可能在 fencing 后继续执行本地代码，因此不以 TTL 或旧 epoch 单独证明其已停止写入。

大值的编码、解析和摘要计算应在受限工作队列／工作线程处理，并传递有界分块或句柄；续租、取消和调度只使用必要的身份、状态和引用。SQLite WAL 仍只有一个写者：分批写入和最终短事务用于限制争锁，线程本身不能消除写锁。资源饱和时按接管边界背压，已失去资格时沿原 Attempt 进入核对或观察，不为赶进度延长资格或复活旧执行者。上述内容是用户确认的设计方向，不表示 ValueStore 或大报告端到端路径已完成验收。

可信部署可通过协调端 `valueStore.maxBytes` 配置内容原始字节的逻辑额度，并通过 `maxConcurrentTransfers`、`maxPendingTransfers` 配置分块处理的有界并发和队列；默认逻辑额度为 `Number.MAX_SAFE_INTEGER`，默认并发和排队数分别为 2 和 64。启动在取得协调权前核对配额账目，并拒绝低于当前及已保存 Attempt 值上限的额度；已有占用超出新额度时仍可启动并清理，原身份的既有预留可继续，新预留受限。额度不包括数据库、WAL、协议元数据、内存和文件系统开销，也不是物理空间预留。当前 v4 分块报告路径只用于显式测试装配，普通生产启动不声明该能力。

v4 超限报告按原 Attempt 保存的值上限裁定。有限诊断、适用的当前 Action 暂停和原报告身份回执同事务提交后，发送方收到成功处理确认 `{stored:false, diagnostic:true}`，停止重投原报告；它不代表 Action 成功或超限原文完整保留。提交失败或未知不能返回该确认。迟到报告只记观察，不能暂停新 Attempt 或覆盖终态；回执及来源描述独立保留，原超限内容回收后仍可按原身份核验并重放确认。

schema v40 开始允许已由引用报告确定成功的 Capacity Action 将 `snapshot_json` 存为 JSON null，并通过 `snapshot_projection_id` 关联不可变模板。原结果和最新观察分别绑定来源，控制记录、revision、报告及提交回执相互核对；查询、同键动作复用和恢复经显式读取器重建完整值。终态管理授权只读控制记录，终态后的观察继续引用原结果。这种报告模板仍仅用于符合原门禁的成功终态。

schema v41 另提供 `action-fields-v1`：结果及最新观察合计超过 65,536 字节时，快照只保存结果类型和观察 ID，完整结果由 Action 的结果列／结果引用提供，观察由不可变观察记录提供；适用于非终态、失败、取消及远程 Action，也覆盖成功模板过大的回退路径。小值保持原格式，此阈值是内部表示选择，不是公开接管上限。观察 ID 经延迟外键约束，更新快照与新增观察可以同事务按不同顺序写入，不能提交悬空引用。认领、派发和检查点更新使用单独的内部状态类型，不重建结果；公开查询经统一读取器还原完整值，并在异步读取后复核行版本。启动容量估算计入被引用字段，不把元数据字节数当作响应上限。取消清理读取大观察时允许让出事件循环，仍在提交时执行原 CAS 和效果证据门禁。结果接纳、远程完成和人工核对沿原事务写入，未改变 Core 的提交边界。这不代表 Run/Core、远程观察、失败结果列等全部大值路径已去重，也不代表 v4 可以生产启用。

schema v42 将报告结果引用扩展到 `execute` 和 `reconcile.settled` 的成功／失败结果：Action 结果、Fact 和结算历史绑定同一个原报告，查询时校验来源及结果摘要；取消仍为管理终态，不采用报告中的取消结果。输出校验失败继续记录自己的有限失败，不把无效成功载荷当作失败结果来源。涉及引用报告或引用 Fact 的等待统一交给 Run 调度器的事实快照条件提交裁定，复用 `wait-fact-witness-v2`、历史投影和 frame 引用，不再在报告结算时内联整份 wake。若结果先提交，过时的超时快照提交失败并重读；若超时先提交，后到事实保留但不改写等待赢家。

事务封存使用受限制 JSON 的结构化复制，实际持久列分别编码，未决批次读取也不拼接整批字符串。启动前的引用容量估算仅做只读分块完整性核验，不要求尚未取得的协调权，也不产生执行资格；正式投影读取继续检查所有权。

完成请求大于 16 KiB 时，`core-completion-ref-v1` 用已保留的 frame candidate 和已接受输出校验作业作为来源；回执固定规范字节长度和摘要，读取时检查实际内容，再沿原 Core 交接校验。大输出校验上下文用 decision 摘要代替再次嵌入输出，校验器仍收到完整的原生值。小请求沿用内联表示，旧回执双读；不在 Core 事务中另行暂存或发布 ValueStore 内容。

schema v43 为远程完成增加不可变的 frame 结果来源。大结果的父 Action、观察、Fact 及历史分别绑定同一子 Run 的完成决策和原 `core.complete` 回执；来源操作使用延迟外键，子 Run 完成和父结果仍同事务提交。Run 调度器用事实快照条件提交处理后续等待。schema v44/v45 将大 Run outcome 和两类完成事件也绑定该来源；运行控制元数据继续可直接读取，公开查询显式重建完整值，启动容量估算包含被引用内容。来源引用不能当作业务输出暴露给 SDK。

Core 未决完成的事件核验按原提交回执筛选，不能把同 Run 先前 frame 的决策事件计入本次交接。恢复读取引用时仅允许已关闭旧连接、取得恢复所有权之后的证据读取权限；不借此开放业务派发或提前解除冻结。

schema v46 的 `driver-conclusion-ref-v1` 已扩展到超过 16 KiB 的 dispatch/complete Driver 报告，分块不超过 65,536 字节；小报告仍内联。原 Driver 接管事务在原 session/lease 门禁下发布来源，report、candidate 及对应候选回执共享来源，complete 的输出校验 payload 也引用它。读取检查原 driver.reported 回执、frame、发布状态、长度及摘要；节点按受认证的输出校验分配读取分块后，业务校验器收到完整原生输出。源读取失败不提交 valid=false，只有实际业务校验器拒绝才产生输出校验失败。普通推进按块读取并让出事件循环；启动及恢复证据读取仍保留独立门禁。当前私有节点能力为 `fragment-2-report-finalize-3-validation-ref-1-driver-ref-1-dispatch-bind-1`，不支持的旧节点在注册/领取前被拒绝，不能误读引用空槽或紧凑准备上下文。

较大的 dispatch 准备上下文使用 `dispatch-originals-v1`，保存 frame、整批决策摘要及本作业所需原始 Action 的键和摘要；不再为每个 Action 重复内联整批 decision。协调端从实际候选核验原始 Action 后生成绑定，节点仍校验最终 prepared 请求、固定版本和策略。绑定依赖原受认证 assignment/准备作业，摘要本身不授予执行权限。小上下文和已持久化的旧完整上下文保留读取与比较，重准备/恢复按实际存储格式核验。

大 dispatch Core 交接请求使用 `core-dispatch-ref-v1`：引用已保留的候选、同 frame/round/generation 的准备结果及已 accepted 的校验作业。Action/子 Run 初始化元数据仍保留在请求中，只将可由已固定 original/resolved 请求恢复的槽位替换为引用；源字节长度、摘要、校验分配身份同时封存。恢复先核对原 core.suspend 回执并重建原请求，再执行既有 Core、租约、预算、取消、Action、子 Run 及事实验证。不在 Core 回调内增加暂存或独立发布事务；小交接及旧内联回执保持兼容。

schema v48 为大 dispatch 准备数组增加来源表示：`original_json` 引用同 frame 的候选 Action 键与摘要；`rewritten_json` 引用同轮次 accepted 校验作业及其原 `validation.reported` 回执；`resolved_json` 引用原改写内容，只保存固定版本、轮次/代次和摘要。无 Hook 时改写内容复用原始来源。新 rewrite 作业按单个 Action 创建，全部结果覆盖原始集合且通过身份核验后，才原子推进整个 frame；旧整批 rewrite 作业仍可读。过期后显式恢复只重建新轮次作业，复用原 frame/候选；版本指针变化仍在原轮次内重新准备，不重跑 Driver。

较大的 `run.decision_committed` dispatch 历史事件使用 `run-dispatch-history-v1`，引用原候选与同事务 `core.suspend` 回执，公开查询显式还原原生 decision。来源不符拒绝读取；Core 恢复还原后继续校验完整原始证据。`run.candidate`、`run.rewrite_prepared`、`run.dispatch_resolved` 的操作请求也使用对应来源表示，不在 history 再内联整批数组。schema v48 不改写旧记录；旧内联数组、历史及旧整批校验作业保持读取兼容，旧协调端不能打开较新 schema。这是存储层兼容边界，未改变公开 SDK 类型。

schema v49 增加 Action 请求来源：大原始/固定请求不再重复嵌入可变快照，`requestSource` 保留路由槽位与摘要，接管历史 `action-request-history-v1` 关联原 frame、准备结果和同事务 Core 回执。读者显式还原完整请求并核对身份；新快照在报告到达后继续保留请求来源，已有旧报告投影不回写。准入 payload 的 `valueSlots` 只复用本 payload 内内容相同的 input/config，输出校验可复用重复 config；节点还原后才执行原有校验/授权。新私有能力为 `fragment-2-report-finalize-3-validation-ref-1-driver-ref-1-dispatch-bind-2`，替代前述 bind-1；旧节点在注册/领取前被拒绝。大校验报告的 `validation-report-ref-v1` 回执引用原 job 载荷并封存摘要，不重复保存整份 assignment.payload；首次接纳及重投仍精确比较完整 assignment，旧回执按原格式重放。

schema v50 将新固定 Action 请求的较大 input/config 放入 ValueStore，`actions.request_json` 保留路由、策略及 `action-input-config-v1` 来源。按原 finalization 身份在 Core 交接前暂存并封存，之后重新建立恢复 witness；发布、Action 接管及暂存登记删除同事务完成。仅带完整来源声明的 `core.suspend` 允许这类发布，恢复必须核对原回执、发布绑定及内容。`action-assignment-v1` 领取回执引用固定请求，重放先检查资格再还原，发送节点的仍是完整请求。暂存回收用原 frame/round、准备代次、分配和工作状态的条件写证明失效，小请求与旧内联记录双读。具体范围及有限验证见 [固定请求分块记录](reports/p4-fixed-action-request-2026-11-02.md)。

schema v51 继续让子 Run 复用父 Action 固定 input/config。`parent-action-input-v1` 在 Run 快照、frame 和接管历史中保留父 Action 身份及摘要；读取验证持久父子链接、主体、根任务和固定 Agent Ref，再还原原生输入。Run CAS 核对原存储快照；Core 回执恢复比较还原后的 frame。新 `child-frame-assignment-v1` 只压缩协调端领取/报告回执，节点仍收到既有 assignment。旧内联格式继续读取；首次接管与父子链接、历史、Core 交接同事务提交，不增加子 Run 输入分块副本。有限验证及剩余边界见 [子 Run 输入来源记录](reports/p4-child-input-source-2026-11-02.md)。

schema v47 将新 Driver 来源的暂存身份与首次预留同事务记录。仅在原分配被替换/结束，或所属 Run 已业务终结后，才经条件提交将未发布来源标为 deleting，随后分块回收。成功接管同事务解除暂存登记，已发布数据保留；已授权但未完成的回收可继续。旧版本没有来源登记的孤立值不凭 TTL 或协调代次推断安全删除。

可选 `fragmentStagingParent` 的磁盘暂存采用父目录登记库及每个所有者的 SQLite 生命周期排他锁。创建前登记精确目录身份，共享父目录的进程共同核算逻辑预留；回收需取得原所有者的 OS 锁，活进程、未知文件及旧版未登记目录保留。进程终止释放 OS 锁后，后续实例可安全回收已登记目录。逻辑配额不覆盖 SQLite/WAL 及文件系统开销，默认系统临时目录的同类暂存实例也共享这个额度。

schema v53 复用已提交 Driver 决策承载较大的继续点：`driver-continuation-v1` 固定 Run、frame、原 Core suspend operation 及内容身份，Run、后续 frame、管理回执与恢复证明不再内联状态。读取必须同时核对原决策、已提交 frame、Core 回执及内容，Agent 仍取得完整原生 continuation。新继续点仍与事实消费、Action、wait 和 Core 交接共同提交；同 frame 重求值、唤醒、取消和重开不更换原来源。该迁移也允许已有 frame assignment 描述复用继续点来源。

同一 v53 为大检查点增加 `checkpoint_value_staging`。分块暂存固定原协调 epoch，保存事务一次发布值、checkpoint revision、Action、操作回执和历史；其余记录使用 `checkpoint-value-v1`。operationID、expectedRevision、CHECKPOINT_BUSY、原 Attempt／租约及有效取消门禁保留。同身份必须比较完整规范字节；并发同参及提交确认丢失查回原值，不把暂存成功当保存成功，也不据检查点未知重做外部效果。旧内联继续读取。

schema v54 的 `command_value_staging` 复用同一 ValueStore，为人工 settle、resumeRun 和 adoptVersion 的大值／evidence 提供原命令来源。来源发布与命令准入同事务，应用与 Action／observation／Fact／回执／history 同事务。`legacy_report` 投影复用原报告与原 Action/Attempt/phase 接纳证明。schema v55 的 `node_policy_staging` 将大策略配置保存一次，固定 preparation、Action 及校验载荷复用原注册来源和版本元数据。输出校验同时复用固定 Action input/config，经原 `readValidationValue` 分块读取后才调用插件。

普通生产 reportAction 的大值同样通过该共享 epoch 暂存登记进入既有 report-value 发布流程，不依赖可选 spool 或 v4；发布、暂存采用和回执保持原子，重投复用原已发布值并精确核对字节，旧内联回执保持原身份。Agent 输出校验的大 config 以 `runConfigSource` 复用根命令或父 Action 已发布来源，绑定原 output job、Run/frame、主体与固定 Agent，通过同一私有读值入口还原，不增加值副本。

schema v56 的 `validation_value_staging` 为较大普通校验结论／rewritten 数组保存唯一来源，发布与原 job 接受及 validation.reported 回执原子提交，准备和恢复读者显式还原。回放必须包含原 valuePublications 集合并比较完整内容。新增 epoch 暂存仅在明确 abandoned 或原 epoch 已失效且未发布时回收；发布来源保留，提交 unknown 交原恢复程序裁定。以上迁移均追加，不改旧迁移校验和，不批量改写不可变历史。

本轮有限读写矩阵、故障与兼容证据见 [P4 收尾记录](reports/p4-close-2026-11-02.md)。小元数据和旧内联记录继续读取；原生 `Json` 物化、部分内部证据读取与 SQLite 仍受宿主能力限制，不提供硬实时或实际内存／磁盘上限。v4 独立 control/report 绑定继续只用于显式测试装配，本轮普通生产 v2 通道的分块改进不自动授予 v4 上线资格。

当前 P0 私有批次以 `operationID` 查找提交证据，身份摘要为规范化 `{kind, subjectID, request}` 的 SHA-256，并同时精确比较种类、对象及规范化 request 原文，不能只依赖哈希。request 必须包含主体、expectedRevision 和该用例全部语义输入；结果、证据等影响提交含义时也必须包含在内。SQL writes、为落表生成的行 ID 和时间不属于语义身份，重投可重新生成物理批次，但必须回放原提交结果而不再次写入。

正常批次提交的 JSON 列只能通过 `{json: value}` 类型绑定或允许的 SQL NULL 写入，复制、受限制 JSON 校验、规范化编码和 SQL 编译均在 BEGIN 前完成。私有 DML 只接受明确支持的写入形状，不允许 JSON 字面量、函数构造或拷列绕过类型绑定，也不接受调用方 RETURNING、注释或多语句。持锁期间用同步 run 的 changes 核对声明行数，不用 `RETURNING *` 拉取并遍历快照；已有提交回执的 JSON 解码在释放写锁后执行。旧格式数据的一次性迁移转换单独处理，不能成为正常提交或续期的热路径。

默认打开 `SQLiteStore` 是认领新的持久 coordinatorEpoch，属于协调权接管；每批写入先在同一事务 CAS 当前代次，旧协调连接不能继续提交。`readOnly` 观察连接不迁移、不认领代次、不能提交；显式 coordinatorEpoch 仅用于同一协调者持有的可信附加连接，例如并发 CAS 夹具，不能发给节点或用作 Worker 凭证。该存储屏障不代表旧进程或在途外部请求已物理停止，Engine 的协调者接管流程仍需后续贯通。

T03 的 `startCoordinator` 先完成配置的纯校验，再用 `deferAuthority` 打开/迁移唯一 `SQLiteStore`，注入查询处理器并等待监听 ready，最后单次 `claimAuthority()` 后才返回可用服务。监听成功本身不开放 RPC；未激活时门禁拒绝接入。配置或监听失败不认领新代次。默认直接 `new SQLiteStore(...)` 仍立即认领，兼容 P0；公开 Session 的连接、查询及关闭不创建协调存储连接。

deferred 打开并非无写入：它仍可建库或迁移，schema 升级前须停止旧 binary。最终 claim 一旦可能提交，确认丢失按 uncertain 核对持久权威，不能回退代次来假装启动未发生。因此“配置/监听失败不抢占”不能推广为所有启动失败无数据库变化。

v5 仅追加 Action 完整快照列与默认版本指针表，不改 v1–v4 校验和；旧 Action 没有快照时明确报存储记录无效，不由查询层补造运行字段。查询以标量 ID/revision/请求/结果与快照核对，子 Run 沿持久父 Action 链核对原主体、根与固定定义。T04 的 v6 追加 definition_catalog、node_sessions 和 node_definitions；不改 v1–v5 校验和，版本采用仍归 T18。

T04 的登记、续期、领取、报告和轮次接缝由 Capacity 私有 NodeService 集中构造原子批次。领取/报告去重物理复用 history.operation_id/request_hash/request_json/result_json，不重复建立 claim_receipts 表；完整语义身份和精确比较规则保持不变。新批次可带标量 validBefore：存储在锁前采样协调时钟，取得 BEGIN IMMEDIATE 写锁后使用内置单调时间保守计入编码和等锁耗时，到期则整批拒绝；不在锁内调用宿主时钟或 JSON 编码。原确定回执仍先比较身份并回放。

节点所选 Policy 的每份 config 在 SDK 复制后按 canonical JSON 的 UTF-8 字节数检查；大于 `maxValueBytes` 拒绝，等于允许。bootstrap 将公布的 `maxValueBytes` 注入 NodeService，`register` 在原回执分支之后、新登记写入之前逐份复查，因此直接节点请求同样受限。降低值限制时，已接管且仍有效的会话同参重投保留原登记回执，新登记按当前限制检查；认证与 Message 的 `maxPayloadBytes` 请求体门禁独立适用。这是 T04 登记边界，不能据此认定 T20 的所有业务值、报告、frame、分页或背压已经完成。

正常启动保留 schema/迁移及连接配置校验，不执行全库外键扫描；完整外键巡检属于按需运维。SQL 数值字面量不得超出安全整数范围，整数列的增减附带范围条件，避免存入 Node 无法读取的元数据；耗尽时条件提交失败，不允许代次回绕。后续实现租约与续期时使用窄表或有界标量投影，避免每次续期读取或重写大 snapshot。持久后端不会替用例自动验证 request 是否完整；从 T05 开始由 Engine 按用例集中构建语义 request、条件 SQL 与提交批次，不能让五模块各自散写或各自 commit。

以下为候选逻辑表；物理列名和索引可在实施时细化，但唯一约束及原子集合不能削弱。JSON 载荷存受限制规范化数据，查询、资格和去重关键字段独立成列，避免只扫描大 JSON。

| 记录 | 关键内容及约束 |
| --- | --- |
| domain / schema_migrations | 唯一 domainID、协议/数据库版本、coordinatorEpoch、公布限制及域内稳定游标认证密钥；迁移结果可核对 |
| commands | 主键 `(principalID, requestKey)`；operation、target、原请求规范化内容、指纹、pending/applied/rejected、原返回快照或错误、控制处理进度 |
| definition_catalog / version_pointers | 定义按 `(type,id,version)` 唯一；默认指针按 `(kind,id)` 唯一，保存 revision、Ref、采用依据 |
| node_sessions / node_definitions | nodeID、incarnation、有效期、可处理 Ref、并发度、停止模式；同一 nodeID 仅一个有效会话 |
| claim_receipts | 唯一 `(incarnation,claimRequestID)`；绑定领取类型/完整参数、原工作分配或空结果及授予记录，不能通过重投新开 Attempt |
| runs / root_budgets | Run 身份、主体、固定 Agent/input/config/limits、继续点、Core 快照、frameCount、wait、阻塞、终态、取消屏障、revision、推进资格；root 计数条件更新 |
| frames / frame_candidates / waits | 不可变 AdvanceInput、frameID、处理状态及消费事实 ID；未提交候选 Decision 与 frame 分别保存；waitID、动作 key 集合、固定 deadline、唯一 winner、唤醒快照 |
| actions | 唯一 `(runID,key)`；单调 creationSequence、original 与最终 request、revision、执行计数、检查点、终态来源、取消、阻塞、子 Run 映射 |
| attempts | 唯一 `(actionID,number)`；执行节点/代次、模式、处理阶段、execute 意图、报告身份、开始/结束时间 |
| checkpoint_operations | 保存操作 ID、actionID、Attempt/代次、期望 checkpoint revision、值及确定回执；同一操作不可换内容 |
| observations / history | 稳定来源键唯一的观察、原报告、证据、校验、指标和采用标志；只追加历史及 Core operationID 唯一索引，关联迁移和业务提交证据 |
| prepare_rounds / validation_jobs | roundID、所属命令/frame/报告、首次固定 deadlineAt 和状态；稳定 jobID、完整载荷/Ref/主体、assignmentID/代次、node incarnation、分配期限及校验回执 |
| work_items | 稳定工作身份、种类、关联轮次或业务对象、处理阶段与确定结果；覆盖调度、纯校验、控制收尾及清理唤醒 |
| facts | 按 Run/Action 唯一关联的确定结果；事实与权威结果同事务写入，frame 只确认其输入中的事实 |
| child_links / cancel_jobs | 源 Action 到唯一子 Run 的映射；取消屏障身份、首因、清理游标、待处理关系及已确认项 |

数据库只承载一个协调域，故表主键可以省略 domainID；所有网络身份仍包含该域。ID 使用不透明随机身份并持久关联；稳定关系靠唯一约束保证，不靠客户端猜测 ID。

`runs.revision`、`actions.revision` 和版本指针 revision 分别递增，不能相互替代。rootActionCount 只有新逻辑 Action 接管才增加，重投、恢复 Attempt 和查询不增加。frameCount 只在首次持久建立新 frame 时增加，与 maxFrames 比较；同 frame 重求值不扣名额。检查点 revision 跨 Attempt 延续；execute 计数与 Attempt 数量独立。

节点领取和报告通过稳定工作身份、分配关联及结果指纹去重；响应丢失回查或重投同一工作，不靠连接存活保存进度。Run、Action、子 Run、事实和清理待办均在协调库中，故不建立物理 inbox/outbox、独立 core_operations 或 query_snapshots 表。Core 提交证据可以合入 history，但 operationID 的唯一约束、权威快照和对应业务提交的关联不能删除。

幂等、映射、回执及恢复必需记录首版保留至显式域重置。历史暂不自动清理；游标不复制整份 View，也不自动过期，所需序列与域内认证密钥在重启后保留。后续归档、密钥轮换、游标过期和有限保留期需要兼容协议，不能隐式删除去重或分页依据。

<a id="D04"></a>
## D04．原子提交与命令处理

提交顺序决定权威结果。校验、准备和执行可以在事务外发生，实际写入必须重新检查当前条件。事务回滚不能留下部分接管、部分预算扣减或已消费事实。

| 提交用例 | 必须共同确定的记录 |
| --- | --- |
| submit 接管 | pending 命令、根输入纯校验结论、默认指针 CAS、Run、根限制和初始待办、接管历史、命令回执 |
| 新 frame 建立 | 有效推进资格、适用的 Core start/resume 快照及 operationID 证据、唯一新 frame、maxFrames 检查及 frameCount 增加、固定 Run/继续点/wake 输入与待办；不提前消费事实 |
| 已有 frame 重新认领/激活 | 有效新推进资格、原 frame/候选关联；仅 suspended 时正常 resume 并写证据，原句柄稳定 active 时不迁移；冷启动或 unknown 先按 D09 处理，不新建 frame、不增加 frameCount |
| 候选与准备轮次建立 | 原 frame 未消费、合法候选 Decision、固定轮次 deadlineAt、纯作业和待办；不接管 Action、不消费事实，可释放 Driver 本地槽及推进资格 |
| dispatch 决策 | frame 未消费、有效资格/取消/预算/准备指针条件；消费指定事实、新继续点、Action、Agent Action 对应的唯一子 Run/映射、wait、Core 挂起快照及提交证据、work_items、历史 |
| complete 决策 | frame 条件、已校验 Outcome/验证依据、Core 完成快照及提交证据、Run 终态、剩余动作取消屏障/清理记录；子 Run 完成时共同接纳父 remote 观察、可采用结果及 facts |
| Attempt / execute | 有效 Action 认领及处理模式；派发前另提交 execute 意图、executeDispatched 与计数，不在事务内调用能力 |
| 检查点保存 | 原保存身份、有效资格、取消检查、checkpoint revision 条件、新值及回执、历史 |
| 报告接纳 | 来源去重、观察及指标、可采用结果/对应来源、适用阻塞变化、终态时间、facts、wait winner/适用唤醒工作及历史 |
| 取消接管 | 命令回执、首个 CancellationInfo、旧业务推进隔离、对未终结动作生效的屏障、可靠清理记录及历史 |
| 父子关系接管 | 作为 dispatch 的一部分检查有效取消并创建唯一子 Run/映射及工作；不存在另一个延迟 Invoke 创建阶段 |
| 管理变更 | 命令身份、状态/revision 条件、必要纯校验结论、只核对排队或处理授权/观察、依据、历史及命令回执 |
| 版本采用 | 命令身份、已登记 Ref、指针 revision 条件、采用依据、历史及命令回执 |

Core 句柄集中在协调进程。既有提案/确认机制的回调只执行本地同步事务：核对 before、operationID、Run revision 与代次，共同写入 after、operationID 唯一提交证据及该用例业务记录，成功后才让内存 Core 安装候选。每次迁移只有一条按 operationID 唯一的提交证据；同事务其他历史可关联它，不各自争用唯一键。正常确认不经过节点网络，也不要求独立持久 prepare 事务或完整提案表；尚未提交的内存 proposal 在协调进程重启后可丢弃，按数据库权威状态恢复。

本地确认仍不能把 COMMIT 异常当成确定拒绝。存储在 COMMIT unknown 或回滚失败后冻结后续写入；事务仍 active 时查询也拒绝，不能把本连接未提交的证据作为权威结果。Engine 必须停止新派发并隔离相关 Core 句柄，按原 operationID 及同事务业务证据核对；证据不能确定时停止该用例。提交后内存尚未更新、客户端响应丢失或协调进程崩溃，也由快照、提交证据和命令回执裁定，不能因没有单独日志表而重新执行。Engine 完整处理及重开连接的责任见 D09，P0 存储冻结不等于该闭环已经实现。

公开变更命令先认证/授权，再按 `(principalID,requestKey)` 查回执。相同内容已应用时直接回放原 JSON 快照，不重新解析默认版本或检查最新 revision；不同内容拒绝。首次命令才校验当前状态及预期 revision。

需要事务外准备的命令先保存 pending 身份、准备轮次和控制待办，再异步处理。根 submit、dispatch、operator settle、正常完成输出校验，以及需要远程验证的执行报告都复用下面的纯作业机制。工作分配绑定 command、frame 或既有报告、固定 Ref、完整载荷及调用主体，不把节点代码带入 SQL 事务。恢复者从持久原请求或候选继续，不能依赖请求进程内的闭包。最终业务变更与 applied 回执同事务；确定拒绝与 rejected 回执同事务。pending 不是接管成功响应，也不能带半个成功结果。

### 有界准备轮次与纯作业分配

部署配置有限正值 prepareTimeoutMs；轮次首次建立时保存显式 roundID，由协调时钟固定绝对 deadlineAt。deadline、job、assignment 和验证结论都绑定该 roundID。作业改派、默认指针重准备、命令重放和协调端重启都不重计该期限。已知输入无效、权限拒绝或未知 Ref 可立即确定结束，不把它们当成等节点上线的问题。

同一固定校验载荷的 jobID 在改派中保持不变；每次分配生成 assignmentID、递增分配代次并绑定 node incarnation。分配有有限期限，不超过轮次总 deadlineAt。尚无 accepted 结论的作业在节点会话失效或分配过期后可以重派，新分配隔离旧结果；重复回执先找原确定结果，同身份异内容拒绝。默认指针改变导致载荷/Ref 变化时结束旧作业、创建新作业，但仍属于原准备轮次。

纯作业领取、回执去重及分配超期门禁在节点最小注册阶段就提供，不依赖业务 Run/Action 租约、Core 或 Capacity Attempt。首次接纳回报必须在事务中检查当前 roundID/job/assignmentID/代次、完整载荷、未到分配期限，以及对应 node incarnation 的会话仍有效；不能只比身份而等待后台扫描隔离。无需额外密码签名凭证。

在有效分配内持久 accepted 的验证结论，后续在同一未过期轮次、同候选/载荷和仍适用的 job 下可复用，不因来源节点后来离线或原 assignment 计时到期自动作废；分配期限约束首次接纳，不代替轮次期限。最终业务提交仍检查当前权限、轮次及结论绑定。显式撤销、载荷/指针重准备、作业替换或新 roundID 隔离旧结论；同 frame/同载荷显式重开也不复活旧 job/assignment/proof。

根 submit/operator 在总预算内暂时缺节点时保持 pending；总期限到达后，只有权威事务确认命令尚未 applied、没有未决业务提交，才能写 VERSION_UNAVAILABLE/rejected、ErrorInfo.retryAfterMs 并隔离旧工作。原键永久回放该拒绝，新请求键才重新尝试；数据库不可用或提交 unknown 不能靠计时器猜成拒绝。dispatch 或完成准备超时则不消费 frame，保留候选，并在 Run 仍未终结且未有效取消时设置 blocked=VERSION_UNAVAILABLE，将建议间隔写入 Issue.details.retryAfterMs。错误/阻塞 details 均关联阶段、roundID 和原 deadlineAt。已提交、已取消或终态不被超时处理覆盖；只关闭失效轮次。显式 resumeRun 才为同候选建立新轮次和新 deadline，节点上线不会自动解除该阻塞。

已有外部副作用的 execute/reconcile 报告不适用丢弃式命令拒绝：轮次到期仍保留原报告/待验证观察及阻塞，不重新 execute；后续核验沿其恢复接缝处理。正常完成校验和已有执行报告也使用相同分配身份与期限，区别在超期后的对象状态，而非另造无界等待。

指纹与语义 request 的规则见 D03；用例构建时必须将主体、预期版本及适用的结果/证据纳入身份，不能把整份物理 SQL 批次当成原请求。无效信封或认证失败不占据可重放业务身份。确定未提交的拒绝与可能已提交的传输中断分别映射 rejected/uncertain。SDK 在后者用原 requestKey 查询或重提，不能生成新键“重试”。

<a id="D05"></a>
## D05．执行资格、调度与资源释放

Run 推进与 Capacity Action 处理分别拥有租约和递增所有权代次；Action 处理回合对应 Attempt。权威资格由协调端检查 `(身份, owner incarnation, epoch, expiry)`，不依赖节点本地时钟。Core token 仅在相应 Run 的合法迁移中使用。

认领、续期、释放和权威提交均检查当前代次。新所有者取得 E+1 后，E 的提交永远不能再成为权威；同一事务存储裁定竞争。Worker 重启生成新 incarnation，不因 nodeID 相同继承旧资格。活跃同 nodeID 冲突拒绝；过期会话替换必须隔离其全部旧写入。

内部领取请求按 `(incarnation,claimRequestID)` 绑定原领取类型、完整参数及结果；认领和回执同事务提交。响应丢失后同参数回放原工作或原空结果，不另认领工作、不新建 Attempt；同身份改参数拒绝。回放前重新检查认证、原工作关联及其当前未过期资格；已到期、撤销、终结或被接管时拒绝，不能在同 ID 下改派新工作。节点需要下一次独立领取时使用新 claimRequestID；重复回执不算新的 grant，不得以重投时间延长原保守截止。

节点维持有限 Run/Action 并发槽。Driver 返回并持久保存候选 Decision 后即可释放本地编排槽，不必等待纯校验结束；等待准备时 Run 推进资格也可释放并重新认领，候选本身不携带旧资格。最终接管业务仍须取得当前有效推进资格。Run dispatch 提交后挂起，Action 可以独立继续；等待、blocked 或长期外部核对不占用一个持续运行的 Driver 调用。协调端通过持久待办及期限索引唤醒工作，不能只靠进程内定时器保存等待。

Engine/Host 管理的阶段在外部 await 返回后，必须重新验证资格及有效取消，才允许新的派发、检查点写入或业务提交。固定策略和当前收紧策略的授权等待同样如此。协调连接中断后停止新认领、新派发及检查点写入；不立即 abort 已派发的 I/O，允许其在保守有效期内完成并保留返回报告。断连不构成继续执行新受管理操作的许可。

节点使用单调时钟计算保守截止：最后一次已成功确认的 grant/renew 所对应的请求发送时刻，加该次实际授予 TTL，再减安全余量。未获确认的续期请求、迟到确认或本地计时不得擅自延长已失效或已中止的上下文；达到截止或收到明确取消/失去资格通知时发出 signal 并停止本地新操作。已发出的请求仍可能在其后完成，迟到报告按观察处理。

重连必须通过显式核验：当前 incarnation、epoch 与未过期资格匹配，且未取消、未终结、未被接管，当前权限仍允许，才恢复后续受管理操作。协调端重启不无条件延长数据库中的旧租约，已过期、已 abort、已撤销的旧资格不能因同 epoch 被自动复活。到期旧报告可保留，再由现有核对路径处理。

Capacity 内部多个 I/O 之间的中止依赖实现合作检查 Context.signal；底座不能自动拦截任意插件代码。需要独立身份和恢复保证的步骤应拆成受管理 Action，或由 Capacity 自己提供可靠幂等及核验。

租约过期或 AbortSignal 不证明已发出的外部请求停止。新所有者仍须按效果证据恢复；旧所有者的合法迟到报告可进入观察通道，但不能改权威阻塞、继续点或终态。观察授权检查来源身份与关联，不要求它仍持有可结算资格。

本地为每个 Run/Attempt 串行管理控制调用，避免同一句柄重入；数据库 CAS 和唯一约束才是跨进程裁决依据。SQL 不做外部 I/O，长能力调用不占数据库锁。

同一 active frame 的推进者换代只更新 Run epoch 和工作资格；仅在协调端仍持有原 Core 句柄且没有在途迁移或 unknown 时，可以保持 started/resumed，不为换 Worker 人为增加 suspend/resume。正常 start、dispatch 挂起、等待唤醒 resume 和完成仍按业务生命周期迁移；协调端冷启动仍走 D09 的活动恢复桥。

<a id="D06"></a>
## D06．Driver frame、请求准备与等待

### 固定一次推进输入

根 submit 按 CONTRACT §4.4 登记 pending 命令与有界准备轮次，按指针取得候选 Agent Ref，派给持有该定义的节点执行纯 validateInput。结论绑定命令、完整 input/config、主体、Ref、分配身份及依赖指针 revision；最后事务重新检查授权、指针、轮次期限和请求回执，通过后才创建 Run 并返回 SubmitReceipt。指针变化在原 deadline 内重新准备，短暂缺节点保持 pending；输入非法、未知 Ref 或权限拒绝可立即结束。无可用节点导致总轮次耗尽时才确定拒绝，不创建 Run，拒绝后的工作被隔离。

schema v52 将超过 16 KiB 的根 input/config 暂存为分块来源：命令登记事务共同发布来源、准备轮次、校验作业与回执；暂存本身不占用 requestKey。暂存写者和最终发布均固定原协调端 epoch，未采用或已失去 epoch 的未发布值可回收。`root_run_inputs` 在 Run 接管事务中固定命令来源，后续快照、frame、领取及 Core 恢复记录复用它；原请求按完整规范化内容比较，旧内联记录继续读取。节点通过原有校验值读取入口取回输入，私有能力标识增加 `submit-input-1`。具体实现与有限验证见 [根输入来源记录](reports/p4-root-input-source-2026-11-02.md)。

较大唤醒输入复用既有 wait/fact 与原 Core resume 证明，普通装配在 wake 超过 16 KiB 时也采用 `frame-wait-ref-v1`，不依赖 v4 测试开关。限额按完整原生 frame 的 canonical 字节检查，先于 Core.resume、新 frame 与事实消费，不能按短引用长度准入。等待与未就绪唤醒作业轮询只读取小控制元数据，结果就绪后再还原大状态／事实；资格、revision 和取消仍在发布事务中复核。

较大等待事实历史复用原 report/frame 投影；无此类投影的人工结果使用 `wait-fact-history-v1`，绑定原 Fact、wait 与原提交回执。公开查询先核对关联 Action 权限，再还原完整 outcome；Core 恢复在已证明的固定事实集合上核对原历史绑定，不重复拼装结果。命令回执、等待和历史没有新增并行的值存储。

重等已有完成 Action 产生的大 initialWake 也复用原 Fact witness：`initial-wait-fact-witness-v1` 固定原 Run/frame/wait 与 Core suspend operation，wait、交接请求和历史均保留来源。恢复核对原 Core 回执、原 Fact 和有序历史；调用者传入的 wait 行必须同源。原提交若还发布了其他 Action 输入，核对包含原 valuePublications；不会因本次只等待已完成 Action 而禁止同次提交其他合法 Action。旧内联 initialWake 继续读取。

T05 的 `submit_preparations.limits_json` 保存原请求的显式 overrides；最终接管时合并宿主当前默认值并复核允许范围，完整预算写入 Run。公共语义见 CONTRACT §4.1。v8 仅追加 `(operation,status,created_at,principal_id,request_key)` 队列索引，不改 v1–v7 的迁移校验和。单个 SubmitService 合并扫描请求，以该稳定复合键每批最多读取 16 个窄键，逐个加载命令并处理，批间通过 setImmediate 让出事件循环；到队尾才重置游标，避免前面的 pending 命令饿死后续命令。等待调用不发起全队列扫描，只由对应命令通知唤醒并核对自己的回执；定时器触发合并扫描，关闭或权威读取失败时唤醒剩余调用核对状态。已识别命令的读取失败与持久 rejected 回执分开处理，遵循 CONTRACT §4.1 的确定性规则。

同 Ref 代码、校验器和策略行为一致由部署保证，首版没有 digest/内容比对接口。start 前输入复核只能发现缺少定义或具体输入校验冲突，不能证明任意实现相同；复核失败时阻塞 Run，不调用 advance、不改变接管回执。

首次推进将合法 start、新 start frame、frameCount 和提交证据同事务保存；等待结束后的首次推进将适用 resume、新 frame 和计数同事务保存。输入固定 AgentRunView、继续点、事实 ID/顺序及 pendingActionKeys，建立时检查 maxFrames 并记录 run.frame_created。超限不提交对应 start/resume，不消费事实或新建 frame，取消、核对及确定结果补录仍可执行。

已有 frame 的重求值不新计数：按 D05 检查原 Core 句柄无在途迁移/unknown，已 active 时只变更推进资格；协调端恢复桥留下 suspended 时可以正常 resume 激活原 frame，原 frameID/输入和 frameCount 保持不变。尚未满足等待条件时不 resume、不建 Driver frame。

保存完整 AdvanceInput 后才能调用 Driver；所有重求值使用相同 frameID 和字节语义，不能悄悄加入后来结果。Driver 初始 frame 可直接返回 complete，不经过动作准备或创建空 wait，合法 start/complete 与输出校验即可完成一个纯决策任务。

Driver 是可重复求值的决策器。模型、文件、网络、随机值和时间信息通过受管理 Action 或固定输入取得。Engine 可以验证结构和提交条件，但不能证明插件内部没有偷偷 I/O；这一点是扩展作者必须遵守的契约。输出非法或抛错保存阻塞和有限诊断，不把异常自动转成业务 failed。

### 候选 Decision 与准备等待

Driver 返回后，先按当前资格和 frame 条件持久保存通过基本结构检查的候选 Decision；它是尚未提交的输出，与不可变 AdvanceInput 分表关联，不修改输入或继续点。重复提交同 frame 的同候选可复用，不同候选按协议冲突处理。dispatch 准备和正常 complete 的远程输出校验均绑定此候选，随后释放 Driver 本地槽；等待纯作业不要求 Worker 持有原 Run 租约。

轮次到期时原 frame、候选及未消费事实保留，Run 记录 VERSION_UNAVAILABLE 并暂停。首版不因节点重新上线自动清除此阻塞；resumeRun 按 revision 为同候选开启新轮次和新期限，重新准备后再认领有效推进资格提交，不重新调用 Driver、不新增 frame 或计数。非法决策、业务输出约束失败及永久性 Driver 缺陷仍按原规则阻塞，不自动包装成可用性重试。

### 最终请求准备

1. 检查 Decision、同批 key 唯一、wait 覆盖及基本预算；按 `(runID,key)` 识别旧动作。旧动作仅比较原请求，相同则复用固定 request，不重跑改写和默认解析。
2. 对新动作，加载固定的发起策略，执行同步纯 rewrite；拒绝 key/kind 改变。保留 original，检查改写后完整数据。
3. 协调端解析缺省目标为候选 Ref，记录所依赖版本指针 revision。候选包含完整 input/config/policies，不能只证明 target 合法。
4. 以 validation_jobs 路由至具有目标定义与固定策略的节点，校验输入并授权最终请求；发起节点不必安装远端定义。准备结论绑定 domain、有效调用主体、Run、frame、完整 PreparedActionRequest、相关指针 revision 和分配工作身份。
5. 权威事务重新检查 frame、候选、当前资格、有效取消、根预算、轮次期限、所有准备关联及指针 revision，整批提交。新 Agent Action 同时创建唯一子 Run、映射及子 Run 工作；子输入复用同固定 Ref、同载荷的输入校验依据。指针或准备条件变化时在同轮次期限内丢弃旧结论并重新准备，不能提前消费事实或创建部分 Action。

准备结论只能由分配到该工作的认证节点产生，协调端根据持久工作 ID、分配身份及完整内容绑定核验，不另设跨服务签名凭证；同内容哈希不能替代来源认证。输入校验和授权在事务外执行，最终 CAS 决定是否仍适用。执行/核对前仍加载已固定版本和策略重新校验授权，当前更严格策略以额外约束叠加。

### 等待与超时

dispatch 以动作 key 保存 all-only wait；必须覆盖本批新动作及 frame 快照中的未确定旧动作。绝对 deadline 在首次提交时由协调时钟计算，重投不重计；null 表示没有期限。

报告结算与 facts 保存共同提交，并在同一事务检查当前 wait 是否已经满足，必要时条件写 results winner 和唤醒待办。期限处理同样条件写 timeout winner；第一个成功事务固定唯一唤醒快照。超时只结束这次等待，不结算或重建 Action。协调端重启按持久 wait/deadline/work_items 继续处理，不依赖内存通知。

timeout 快照含已确定 facts 和 pendingActionKeys；求值期间到达的事实留给新等待。新 wait 提交时同事务重新检查 facts，避免早到结果永远等不到唤醒；不允许把新事实混入旧 frame。一次 wait 只建立一个后续 frame，重复工作请求只促成再次检查，frame 上限仍按首次创建计算。

all-only 是候选首版限制：B 未完成且与 C 同时等待时，C 单独完成不能触发 results；有期限时可以在下一 timeout 获得 C 的部分事实。Engine 不偷偷提供未写入契约的任意结果唤醒。

complete 明确取消剩余动作，正常业务成功/失败必须通过 Core 活动态完成；成功值在当前准备轮次中交持有固定 AgentDriver 的节点纯校验，保存与 roundID/frame/固定 Ref/完整 Outcome 绑定的依据。事实消费、Run 完成、验证依据及清理屏障共同提交。子 Run 完成还在同事务建立父 remote 观察及可采用结果/facts，不另投递 Result。结果超大、准备失败或预算超限均保留原 frame/事实并阻塞，不截断事实后继续。

<a id="D07"></a>
## D07．Capacity 执行、检查点与报告

### 一个处理回合

Action 接管时固定最终请求；每次处理认领新 Attempt，持久保存 `automatic-recovery` 或 `recheck-only` 模式及阶段。execute/reconcile 各自创建新依赖，再调用对应阶段；create 不得隐藏业务 I/O，失败时没有派发，dispose 失败只诊断，不能重新 execute 已取得结果的动作。

首次执行在最终校验授权和依赖创建后，再检查资格/取消/预算，提交 execute 意图、executionCount 和 executeDispatched，然后才调用 execute。意图提交与函数调用之间崩溃可能消耗名额；意图本身不证明效果发生或未发生。一个 Attempt 至多派发一次 execute。

恢复按持久阶段判断：确定的非取消业务结果直接复用；可以证明未跨派发边界则可执行；否则 reconcile 或阻塞。cancelled 只确定管理终态，未知效果默认由获授权宿主/管理方显式 recheckAction 或 settle 处理；普通恢复扫描不自动调用它的 reconcile，更不能 execute。既有迟到报告仍可按观察路径保存；已显式发起的只核对回合崩溃后可按原模式恢复。

reconcile 不耗 execute 次数。未终结动作的 automatic-recovery 在 retryable 后仍须有安全依据并通过资格、有效取消及预算检查；recheck-only 只记录建议，不派发 execute，进程重启也不能升级模式。

saveCheckpoint 由 SDK 生成稳定保存操作 ID，携带 Action/Attempt/代次和期望 revision。协调端在取消与资格条件下原子保存值、递增 revision 并写回执，持久确认后才返回。相同 Context 只允许一个在途保存；未知响应查询原操作，未解决前停止该次业务推进。检查点不与外部效果构成事务，恢复不能仅凭 checkpoint 缺少某项就断言该项未发生。

原保存查询返回 null 时，原节点可在重新核验执行资格后，重投完全相同的保存 RPC；保存操作 ID、原 grant、期望 revision 和 value 保持不变，仍占用该 Context 的保存槽。协调端以持久操作身份去重及条件写防止重复保存。null 不声明拒绝，不授权新外部效果，也不允许改用新代次或新操作 ID 复活原请求。

### 唯一报告接纳路径

execute、reconcile.settled、operator settle、子 Run 终态均进入同一个内部接纳用例，复用规范化、固定输出约束、观察构造及条件提交逻辑。retryable/unresolved 也保存观察及指标，但没有确定 result。节点代码不进入协调事务；校验使用已分配的纯工作或可信、完整绑定的已有验证依据。

| 来源 | 稳定报告关联 |
| --- | --- |
| execute | Action / Attempt / execute 阶段 |
| reconcile | Action / Attempt / reconcile 阶段 |
| operator | 已授权管理命令身份及目标 Action |
| remote | 唯一子 Run、其首次终态及对应父 Action |

同一来源同一内容重投返回原 observationID，不追加指标；同一来源不同内容保留冲突诊断，不能覆盖。失败后的新核对回合有新 Attempt，因而是新观察。来源验证失败直接拒绝，不能污染历史。

接纳顺序为：边界 JSON 解析 → 认证并关联报告来源/权限 → Report 结构及固定定义输出校验或匹配验证依据 → 构造观察 → 在事务中重查当前资格、取消和终态 → 一致提交观察、管理结果、历史、facts 及适用唤醒工作。未经授权的报告不能触发目标定义代码。成功值才用 validateOutput；Capacity 失败结果按 Issue 结构验证，remote 还可携带子 Run 的 cancelled。

operator settle 先持久保存 pending 命令、原报告及准备轮次，以 validation-only 作业安排固定定义/策略校验，不调用 execute/reconcile、不创建 Capacity Attempt。作业绑定命令、Action、expectedRevision、Ref、完整报告、主体及当前分配；结束后重新检查命令 pending、当前权限、revision、状态及轮次期限，再原子提交观察/适用结果和 applied 回执。短暂无节点按 CONTRACT §4.4 等待，轮次耗尽才确定拒绝；revision/状态等确定冲突可以提前拒绝，均不修改 Action、不创建观察。命令审计保留原报告，拒绝后隔离所有迟到作业，后续以新键发起。校验/提交 unknown 不由超时猜成拒绝；业务输出不合约束仍按下述合成失败规则处理。

remote 结果直接来自同库唯一子 Run。复用子 Run 完成时持久保存的验证依据，严格匹配父 Action 的固定目标 Ref、子 Run、完整 Outcome 及其首次终态，不再要求父节点安装或调用同一输出校验器。依据必须由先前受管理校验产生；仅有 reported.validated 声明不足以采用结果。子 Run 完成与父观察/可采用结果共同提交，消除完成后代码下线导致重复验证不可用的窗口。

成功值未通过输出约束时，原观察保留 result=succeeded、validated=false、acceptedAsOutcome=false；允许结算时另合成 OUTPUT_VALIDATION_FAILED。Action.outcomeObservationID 与 action.settled.data.sourceObservationID 同时指向原观察，不能伪造原报告为 failed。该情况不自动重试。

非法 Report 或不可序列化数据保存有限诊断；当前有效、未取消、未终态回合可阻塞，旧回合仅观察。execute/reconcile 已有副作用报告缺失校验器或固定版本时，以同样的纯作业分配和总期限等待校验；轮次耗尽仍保留待验证观察和原因，后续校验同份报告，不能重新 execute 或按 operator 命令拒绝丢掉报告。旧资格报告即使结构与输出均合法，也只形成非权威观察，不结算、不产生新的权威结果唤醒、不消费 frame。

已在有效资格下持久接管的 `report_pending` 是协调端的收尾待办。若校验结束时执行资格已失效，且仍对应原 Attempt/代次，协调端通过 Action 快照、当前租约记录和有效取消的条件检查，将观察、明确暂停原因和工作项 `blocked` 一起提交；校验超期则保留 `deferred` 报告并以 `VERSION_UNAVAILABLE` 暂停。此路径不恢复执行租约、不采用旧结果、不重新 execute；新所有者或取消已胜出时只保存观察。后续授权处理沿用受控核对入口。

若取消、其他结果或新所有者已胜出，则报告只追加观察，不覆盖既有 outcome。取消后的确定核对只有在能对应具体未知效果、且无未解决的旧请求/冲突时，才能清除相应 blocked；普通迟到报告不能清除新所有者建立的阻塞。管理取消没有外部来源时 outcomeObservationID=null。

<a id="D08"></a>
## D08．取消、子 Run 与可靠清理

首次有效取消事务固定 CancellationInfo，包括 reason=null，并隔离旧业务推进资格。Run cancelRequested 生效后拒绝新的 dispatch/complete，即使 Core 的取消收尾尚未完成。已完成 Run 上的取消返回原状态，不修改原结果或原因；后续不同键取消只审计，不再次夺权。

取消屏障使所有未终结 Action 立即处于有效取消之下。可以用 Run/祖先上的持久屏障配合关系查询实现，不必在一个事务更新无限后代；但新的派发、检查点、结果结算和子 Run 创建必须检查有效祖先取消，不能只检查尚未更新的本地标志。查询投影也要反映已生效的取消。

内部屏障保存 cancellationID、适用范围和权威提交序列。唯一解析函数 effectiveCancellation(subject, tx) 在同一权威事务视图中返回最早适用取消及首因，命令、认领/续期、派发、检查点、业务提交、结果采用、子 Run 创建、查询投影及清理均复用，不能各自只读本地 cancelRequested。各门禁解释该结果：取消阻止新业务，不阻止合法观察、显式核对、确定事实补录或控制清理。

派生对象保留有效来源及原因，不能按后台首次写到本地字段的时间选首因。例如祖先 R 已生效但尚未传播落表时，后来的子 Run 直接取消 C 仍采用 R 的派生原因；反向提交保留 C。重复命令不生成新的有效取消序列，已先提交的完成终态不被投影改写。

后台清理按持久 cancel_jobs 游标分批建立各 Action 的首个派生取消原因、管理取消终态及子 Run 清理工作。节点通过续期响应、工作查询或重连核验取得取消状态；断连节点仍由有效取消检查与过期资格隔离。已确定 succeeded/failed Action 保留结果；取消屏障先胜出时，后到结果只观察。完成与取消的顺序在同一权威事务条件中裁定，不能按消息到达节点的时间裁定。

Run 取消收尾由专用控制路径执行，不调用 Driver，不等待外部核对，不受业务版本缺失、blocked 或 execute 预算限制。它仍要遵守 Core 未决交接及合法迁移。未知效果继续保留在 Action 和其子树中；管理终结不等于清理效果已经结束。

每个新 Agent Action 与唯一子 Run 在父 dispatch 的同一事务创建，child_links 和工作身份保证重投找回原关系。取消先提交则父 dispatch 条件失败、没有新 Action 或子 Run；dispatch 先提交则取消沿已有映射作用于原子 Run。不再有延迟 Invoke 创建阶段，因此不要求独立取消墓碑，也不使用重建调用代替取消。

子 Run 完成与父 remote 观察、适用结果/facts 在同一事务提交，并复用 D07 的固定版本验证依据；父 Action 取消先胜出时，子结果只作观察。Agent Action 不使用 Capacity Attempt、检查点或 execute 计数，也不接受 recheckAction/resolveAction；其问题沿 remoteRunID 定位和处理。Query/Result 是读取或补建同一权威关系的逻辑操作，不代表需要跨服务投递另一份结果。

传播遇到已终结子 Run 保留终态，但仍恢复它已登记的剩余动作清理任务，再沿持久关系继续后代。清理不因中间 Run 已完成而丢弃。重复传播不改首因，不重置已完成项，不增加 rootActionCount。

根限制在创建后代时继承，深度按根为 0 计算；所有新 Action 原子扣同一根预算。每个子 Run 的 frameCount 从 0 开始，按继承的 maxFrames 独立计数。只允许调用产生的新子 Run，不实现阻塞等待任意既有 Run，避免首版引入任意等待图和未定义死锁语义。

<a id="D09"></a>
## D09．Core 恢复桥与管理恢复

### 不修改原 Core 恢复入口

原 `restoreRunCore` 仍只接受合法 suspended/completed 快照。Core 句柄存放在协调进程；同一 active frame 的 Worker 重启或推进者换代只更换业务资格，不要求 Core 迁移。私有桥用于协调进程重启后重建遗失的活动句柄，不宣称原公共入口支持活动恢复：

1. 排除另一个权威协调进程，取得 Run 恢复控制并隔离旧推进提交；不自动延长旧节点资格。
2. 读取数据库已提交的 Core 快照、operationID 证据及关联 frame/命令/业务记录。已提交的 start/requestSuspend/suspend/resume/complete 采用各自真实结果；旧进程未提交的内存 proposal 已不可能继续提交，可以丢弃，不要求重建一份持久 prepared 状态。
3. 对确认为 started/resumed 的五字段活动快照严格校验数据字段、值及原 token，参考 [实验恢复适配器](../../test/v1/src/recovery.ts) 使用既有纯 `suspendSnapshot` 计算合法候选。
4. 对桥自身的 suspend proposal 执行本地条件确认，检查恢复控制、原 before 和 revision，同事务提交 suspended 及 operationID 证据；不额外持久 prepare。活进程的结果不明仍按下述规则处理。
5. 使用原 `restoreRunCore` 重建。满足业务条件后合法 resume 并生成新 token；取消收尾可从 suspended 直接 complete(cancelled)。尚未 start 的取消通过内部合法 start/complete 终结，不执行 Driver。

禁止直接改快照 state、把旧 token 重新授给业务执行者，或把活动快照传入原 restore。原 token 仅用于验证原活动状态并计算合法挂起候选。桥位于版本锁定 workspace 的私有适配模块，复用 Core 内部纯函数；不默认增加 Core 公共导出或恢复入口。正式打包时必须验证锁定版本与私有接入兼容，不能把深路径偶然可导入当作面向用户的稳定 API。

协调端每个 Run 只保有一个受控 Core 句柄。确认 suspended/completed、数据库一致且没有在途调用或 unknown 时可移除缓存，以后按权威快照正常重建。不得只凭 getSnapshot 的状态回收：它在确认/unknown 时返回最后确认状态，必须先按原 operationID resolve；不能同时留下原句柄及另一份可提交的新句柄。active 句柄不因 Worker 换代或普通缓存回收被任意丢弃。

### unknown 的裁定

同 Run 在协调进程中串行处理 Core 迁移，活句柄最多一个未决 proposal。confirm 是本地同步事务；after、operationID 唯一证据和业务变更共同提交，operationID 证据可并入 history，不要求独立表。COMMIT 异常时仍可能进入 Core unknown，后续写入保持冻结。

活进程按原 operationID 查询证据：已提交则 resolve(accepted)；只有确认本地事务已结束、未提交且不可能继续提交，并核验原权威状态未变，才可 resolve(rejected)。查无证据、I/O 异常或连接中断本身都不是拒绝证明；无法确定时停止该用例，不以新 operationID 绕过。协调进程崩溃后则通过 SQLite 恢复、唯一协调实例及完整权威快照裁定，不必保留旧内存 slot。

存储冻结后如何恢复由后续 Engine 用例实现：先停止新派发、记录原 operationID 并封存旧 Core 句柄，关闭有问题的连接，再重开为新 coordinatorEpoch、隔离旧提交路径，核对原证据及权威状态后才恢复。回滚失败且事务仍 active 时不得从旧连接查询判定；即使新连接查无证据，也必须证明旧事务已结束且不能迟到提交，才能解决 live unknown。新代次不是跳过未知交接或直接释放旧 Core 锁的许可；P0 尚未实现该运行时闭环。

节点与公开客户端的响应丢失仍按工作身份、检查点操作身份或命令 requestKey 查询；Core 在本地并不使这些网络调用必然确定，也不能删除它们的持久回执或去重证据。

非 Core、非取消控制批次的存储 unknown 与 Core proposal 分开处理。在同一数据库的连续历史、无回退/替换/损坏的前提下，业务写入与唯一且不可删的 operationID 回执原子提交；旧连接确认关闭、新写锁及 epoch CAS 提交成功后，新连接成功查询却无原回执，足以确认原本地事务未提交且不能迟到提交。若没有其他在途或 unknown Core 交接，可以结束存储冻结；不安装 Core 前态、不生成 rejected 回执、不由恢复器重放原批次。后续调用方或扫描器仍依原身份及当前资格处理。查询异常不能当成回执缺失；已有回执但身份不符、关闭/取得代次/最终权威复核不确定时继续隔离。灾难恢复回退按 D12 单独处理；本地事务未提交不证明外部效果未发生。

取消控制提交使用独立封存记录：原批次、协调代次、Run 行、工作项提交前后状态、原 Core 句柄及快照。只有 Core 调用尚未发生，或确认已明确 rejected 并释放控制槽，且没有其他在途/unknown Core 时，才进入此恢复分支。取得新权威后，有原回执须匹配提交后工作项；无原回执须匹配封存前态，并复核回执身份、Run、取消屏障、原句柄及最终代次。成功后仅释放冻结、必要时重置同一取消工作项，不伪造 Core rejected 回执，不替换 Run/frame；恢复重置自己的 COMMIT unknown 也遵守同样规则。缺失查询结果与查询失败严格分开，任何证据不符继续隔离。

### v1 隔离范围与宿主诊断

共享 SQLite 存储仍冻结、旧连接关闭未确认或协调权威不可用时，整个协调实例的业务 RPC（含握手与查询）停止，避免发布未决事务中的数据；这不是某个 Run 的业务终态。存储健康而只有个别 Run 缺少冷恢复证据时，仅隔离这些 Run，其余工作可推进。live Core unknown 不因无回执或宿主希望恢复而强制解锁；v1 不实现共享存储冻结期间的独立业务只读服务。

宿主通过 `startCoordinator(...).inspectRecovery()` 查询内存中的隔离 Run、原 operationID、停止原因及安全可读时的协调代次状态。此入口不在 SDK 根导出或 HTTP 协议中；不读取活动/关闭结果未知的连接，不暴露请求、凭证、结果或检查点内容。状态为瞬时观察，不是执行资格。旧协调者显示 `superseded`，宿主应使用当前实例；证据不足显示 `inspect-evidence`，不能将其自动解释为“重试执行”。

受控恢复流程：先保存该诊断，排查存储故障并确认数据库连续、未回退且可用；停止旧节点的新领取并关闭旧协调实例，确认旧事务/进程不能再提交后，在同一数据库上启动新实例，由正常冷恢复桥重新核验原快照、操作、frame 和事实。关闭仍不明确则继续停用旧实例，不能仅清内存标记。外部效果仍须原能力核对；损坏/回退或缺少权威记录不会因重启自动变成安全，冷桥证据不足时仍隔离对应 Run。

### 管理恢复的内部处理

管理端先认证/授权、回放已知命令，再对首次命令检查 revision 与 CONTRACT §9.2 的状态表。resumeRun 不改 Agent 版本、frame、继续点或限制；准备轮次超时且已有候选时，按同候选新建准备轮次并重新校验，恢复激活不增加 frameCount。无候选的暂时性阻塞沿原处理点重试；永久 Driver 缺陷仍只能查询、取消及显式提交修正版本的新 Run。

recheckAction 接管时持久排队并返回 recheckRequested=true；认领时清除此标志并固定 recheck-only Attempt。核对结束或重新暂停后保持 false；不能因后台崩溃丢失模式或自动反复轮询。

resolveAction.settle 走 D04/D07 的有界准备、pending/validation-only/最终 revision 条件提交，不能把收到待校验报告回成成功；确定拒绝之后不再后台结算。allow_retry 仅授权原 Action 的安全重试，不改请求、版本和预算。Run 已终结或有效取消后禁止 execute；遗留 Capacity 效果默认由授权管理入口显式核对/补录，普通扫描不自动发起 reconcile。没有 reconcile 时保留原因，不伪造外部结论。

Agent C08.1 的 allow_model_retry 复用 commands、operator_retry 工作项及 action_retry_authorizations，不增加表或 Agent 恢复队列。共用原报告验证路径，但分别要求 retryable（安全重试）与 unresolved（显式模型风险接受）。协调端启动时复制精确 modelRetryTargets，管理准入和既有 authorizeRetry 在认领/execute intent 再次核对固定 Ref。原命令保留风险接受及 evidence，工作项关联原核对 reportID；一次性消费仍在 execute intent 事务中进行。回执重放、原业务授权、取消屏障、预算、固定版本、迟到观察均复用原路径；普通恢复不会从风险接受生成新批准。

资源型恢复测试需要同时证明资源身份/内容及旧执行者不能继续写；幂等恢复需要真实提供方键/回执语义。只查“未找到”、租约过期、检查点缺失或 AbortError 都不足以允许重试。

<a id="D10"></a>
## D10．查询、历史与实验观察

RunView/ActionView 由已提交记录组装。lifecycle 只反映最后确认的 Core 迁移；调度另看 outcome、cancelRequested、blocked、wait 和内部资格。blocked 不新增 Core 状态；Action running 且 blocked 可以表示部分效果未确定。

异步还原后的授权与权威复核保留；正常并发提交使 Run/Action revision 改变时返回 TRANSPORT_UNCERTAIN/uncertain，由调用方重查原只读请求，不把这种情况报告为持久关系损坏。源身份、快照/标量不符等真实无效记录仍拒绝。T24 的确定性读屏障及相关查询回归见 [报告](reports/t24-2026-11-05.md)。

Run 的主体/祖先/固定定义授权使用显式 RunControl，只含控制字段及结果类别，不为授权重建引用结果，也不将控制类型返回给 SDK。公开 getRun/getRunByRequestKey 和 Run 完成历史经异步读取器验证原 frame/完成回执并按块读取、计算摘要；让位后复核协调代次，返回前复核权限、主体和 Run revision。同步恢复及启动读取保留原证据门禁，不用普通异步查询放宽恢复资格。旧内联记录继续校验读取。该优化不代表所有原生对象复制、业务校验或查询都已异步化。

对已完成 Run 再请求取消时，管理终态保持不变；若原结果已有 `run-outcome-ref-v1`，命令 result_json 和原操作回执复用同一完成来源，冻结当时的响应控制字段，不再复制大输出。命令查询先授权原目标，再校验结果与原请求身份并重建原生值；同键重放及重启保留该响应。启动响应容量估算包含引用背后的完整命令结果。未完成 Run 的取消仍沿原条件提交、屏障及清理流程。

每次终态首次提交固定 settledAt/completedAt；迟到观察仅改 updatedAt 与观察历史。Attempt finishedAt 只在确定该处理回合结束时填写，缺失不填零。通过版本、配置、输入输出、关联历史及 Report.measurements 提供后续实验可用数据，不在首版计算策略排名。

listActions 的首个请求固定成员 creationSequence 高水位，按 `(creationSequence, actionID)` 做键集分页，只返回不高于该高水位且位于上一页之后的成员。成员不重复、不跳过、不混入新建 Action；可变字段按每页读取时的当前已提交值返回，不承诺跨页 View 值快照，不复制全部 ActionView，也不新建 query_snapshots 记录。

getHistory 对固定 subject 保存序列高水位和上一页末序列，按只追加序列分页，后续页不混入高水位之后的历史。两种 cursor 均为服务端认证的不透明编码，绑定 cursor 类型、domainID、principalID、完整查询条件、高水位及排序位置；使用域内稳定密钥校验，重启不失效，不依赖服务器为每次查询保存完整会话。篡改、跨主体/域、条件或类型不匹配返回 INVALID_ARGUMENT，每页仍重查当前资源权限。

首版 cursor 不自动过期；域内密钥与必要记录随数据库可靠保留，后续密钥轮换或记录归档须有兼容协议。分页同时检查条数与响应字节；合法单项须可返回。只读分页不创建业务工作、预算消耗或随轮询增长的整份 View 副本。

观察、history 和 outcome 的来源关系随结果一起提交。action.observed 保存完整可接纳观察，action.settled 关联 outcome、sourceObservationID 和 settledAt；合成 schema 失败也保留原来源。run.frame_created 关联 frameID/frameCount，AttemptView.mode 与 attempt.started.data.mode 明确记录 automatic-recovery 或 recheck-only。完整查询按 CONTRACT 所列最低事件集实现，未知新增事件类型由消费者容忍。

持久 measurements 留在观察元数据，不加入业务 value 或 Fact。重投同一报告不新增指标，不同核对回合不自动求和。实时 onProgress/onMetric 是可丢失的回调，异常只诊断；未报告的消耗未知，不能宣称完整计费。上下文策略、图/向量存储等可在 Capacity 自行持有数据，底座仅固定其引用及证据，不预选记忆结构。

<a id="D11"></a>
## D11．版本采用与扩展演进

定义 Ref 一经登记即按不可变语义使用；同 Ref 多节点实现必须一致。在线路由由可处理定义的活跃会话决定，持久目录用于区分未知版本与已知但离线版本。协调服务重启不清空目录或默认指针。

adoptVersion 只接受已登记 Agent/Capacity Ref，按指针 expectedRevision 条件写并保存 evidence。回退也是一次采用旧 Ref 的新记录，不擦除历史。全新域先启动节点登记定义再采用，首版不新增离线代码上传入口。

默认指针只影响尚未接管的请求。已接管 Run、Action 和固定 policies/config 不随默认改变；旧实现缺失时暂停并可查询原因，不自动换新版。准备期间指针变化按 D06 重准备。候选 Ref、实际接管版本和采用依据均可追踪。

Self-Evolution 首版止于上述采用、证据和回退接缝；不包含自动改代码、自动评估、选择记忆策略或迁移在途继续点。后续策略比较可以注册两版测试 Capacity，显式固定相同配置和测试输入，通过观察取得结果，不修改执行内核。

<a id="D12"></a>
## D12．边界处理、运行配置与验证

### 数据与访问边界

HTTP 原文先做带重复键检查的受限制 JSON 解析，再规范化比较。SDK 内存输入也检查普通数据对象、有限数值、安全整数及循环，不能依赖 JSON.stringify 静默丢字段。对象键排序用于指纹，不做 Unicode 归一化；-0 转为 0，小数按 binary64，精确金额/大整数由业务字符串表示。

解析器、请求校验、结果校验和持久编码复用同一规则。完整 Report、单值、frame、请求和响应分别检查 CONTRACT 公布上限；超大运行报告保存有限诊断并阻塞，不重新 execute。frame 超限保留全部已提交事实。限制设置须容纳合法 View/HistoryRecord，升级降低上限时保留旧记录读取兼容，不能通过截断返回成功。

普通节点大数据请求复用 `/v2/node-request-fragment` 的 1 MiB 帧及原暂存配额，通过私有 canonical 标识逐块编码和接收，不先构建完整请求字符串／Buffer。接收端按 64 KiB 解码、校验摘要及原 canonical 字节，每个 await 后复核认证／协调权，最终仍进入原公开值验证与业务资格判断。旧 v2 bytes 读取保持兼容，内部请求预算按安全整数饱和，不再误用 MAX_STRING_LENGTH 作为分块文档总量上限；单个原生字符串的宿主限制仍存在。

新私有节点能力标识为 `fragment-2-report-finalize-3-validation-ref-1-driver-ref-1-dispatch-bind-2-submit-input-1-continuation-1-checkpoint-1-policy-source-1-command-source-1`，包括本轮校验／Action 来源和 canonical v2 语义。旧节点在注册／领取前明确拒绝，部署须受控同步升级；公开 Json、AgentDriver、Capacity/Policy 回调与 `harness/1` 形状不变。命令读取先授权小元数据，再按块还原适用来源并复核原行、主体及权限；冻结命令片段使用小 descriptor，逐片重新授权，避免重复重建完整回执。启动容量扫描计入真实来源内容，激活前仅使用可核验保守字节界限，认领后核对完整来源。

网络部署使用受认证连接及 TLS 或等效受控隧道。首版由宿主静态配置凭证验证资料、principalID、可组合的 client/worker/admin 角色、操作与定义白名单，以及 admin 的 managedPrincipalIDs 集合或 `*`。不实现通用资源 ACL 或任意任务树共享，未授予权限默认拒绝。不提供内建凭证签发服务，配置热重载不是首版前提；部署通过明确生效的配置更新或受控重启执行撤销。

每个请求使用当前有效配置重新认证和授权。client 的 Run/Action/历史/取消范围仅是根 principalID 等于自身的任务树，后代持续继承原主体；admin 对其 managedPrincipalIDs 所列主体树另叠加允许的操作和目标定义检查，`*` 才覆盖所有主体。worker 只处理被分配工作，其节点权限不替代原业务主体。域级版本读取/采用单独授予目标定义和操作权限，不从管理某棵任务树推导。命令回放、cursor 读取及续期也检查当前权限。

| 接入操作 | 最小授权判据 |
| --- | --- |
| 根 submit | client 角色、允许的 Agent Ref 及部署限制；接管后根任务树保存原 principalID |
| Agent 派生 Action | 原调用主体被允许访问该 Agent/Capacity Ref，且目标 input/config 通过服务端及固定策略授权；worker 身份不替代业务授权 |
| Run/Action/历史查询及取消 | client 仅本主体根任务树；admin 仅 managedPrincipalIDs 范围并满足操作/定义白名单；知晓 ID 不构成授权 |
| 命令查询/重放、cursor | 命令或 cursor 原主体必须与当前主体相同，并重查当前目标权限；admin 管理范围不开放他人的命令或 cursor |
| 节点注册、认领、续期及报告 | worker 角色、获准 nodeID/定义，且工作分配、incarnation、关联身份和适用资格匹配；迟到观察按独立来源规则检查 |
| 核对、补录、resume | admin 角色、managedPrincipalIDs、对应操作及目标定义白名单共同允许 |
| 版本读取/采用与版本历史 | 单独的域级操作/定义授权；不由 managedPrincipalIDs 自动放宽 |

以上配置由协调端持有；未知主体、未授予操作/定义或管理范围一律拒绝。admin 可在授权树范围发起自己的查询并取得绑定自身的新 cursor，但不能借管理范围使用另一主体的已有回执或 cursor。采用受控重启更新配置时，旧连接重新认证，不依赖客户端主动刷新发现撤销。

静态配置由 Message 私有入口 `StaticAuthentication` 持有，`replace(entries)` 在完整校验和复制后原子生效，不持久化 token。`operations` 使用 PublicMethod 白名单；`definitions` 独立指定 kind/id/versions，显式通配需配置 `*`。T04 的 worker 另有 nodeIDs/nodeOperations 显式授权，policy 定义也检查登记授权。私有 /v1/node 通道不进入公开 RPCMap。每次调用检查当前 worker、所属 incarnation 和全部登记定义；长扫描让出后再次检查当前凭证及授权。原业务主体的操作/固定 Ref 授权独立复查。域级采用另需 `domainVersion:true`，managedPrincipalIDs 不参与版本授权；读取版本只需独立查询操作及定义权限。

宿主将存储 `assertAuthority` 注入 RPC：请求信封校验后、二次认证前检查；握手和只读处理结果在返回成功前再检查，防止异步等待期间被新协调者取代。正式启动器在激活未完成时通过私有 `isReady` 直接断开传输，不解析或暂存载荷，SDK 得到 TRANSPORT_UNCERTAIN；真正已失权的 endpoint 仍返回 EXECUTION_FENCED/rejected。两者不得混用，见 [T22 readiness 修复](reports/t22-optimization-2026-11-05.md)。observer 内部读取不受此服务门禁阻止。变更用例的提交回执及不确定性由其实际提交裁定，不使用事后门禁把已提交或 unknown 改写为确定拒绝。

SDK 在每次调用开始固定 signal/timeout 快照，事件注册、aborted 检查和移除使用同一 signal 引用；调用方复用 options 不影响该调用的清理。Session 关闭销毁连接池并结束等待，不发业务取消；当前按 T19 实现停止其本地节点并返回合并的剩余工作报告。

凭证撤销后拒绝该凭证的新请求、续期及工作认领。旧执行报告不能借 observation 通道恢复旧凭证权限；由当前获授权节点或管理方根据服务端保存的执行关联进行受控核对，仍按迟到报告规则处理。凭证及依赖凭证不进入持久请求、配置载荷、回执或日志；只记录必要主体和工作关联。config/继续点/证据由扩展作者遵守数据边界，底座不能自动识别并清除任意业务字符串中的秘密。

### 配置与节点关闭

prepareTimeoutMs、纯 assignment 期限和有限并发度、租约期限、续期间隔、保守截止余量、节点心跳、认领批次、工作重试退让及数据库等待上限由宿主配置。准备总期限与分配期限均为有限正值，每次 assignment.deadlineAt 不超过 round.deadlineAt；已保存轮次不因配置变化或重启延长。等待期限、深度、maxFrames 及动作执行预算按公开契约在接管时固定。续期间隔小于租约期限并留重试余量，初始数值由实施测试给出，不把示例值当性能保证。

测试注入协调时钟、节点单调时钟、事务屏障、网络断点和进程故障点；不靠长时间 sleep 验证竞争。生产重启保持域时间基准，不能把时钟回拨或启动宽限造成的资格延长解释为安全证据；重连按 D05 显式核验，已到期资格不自动延期或复活，恢复仍由 epoch/条件提交隔离旧写入。

drain 停止认领并继续维护在途资格；超时返回 false 后仍处于 drain。interrupt 停止续期及本地新操作，发信号并尽可能释放；失联时协调端等待租约到期。可重复 stop，只能 drain 收紧为 interrupt；关闭节点不等于 requestCancel。Session.close 按契约有限等待并返回剩余工作，不能声称不合作代码或外部提供方已经停下。

### 数据库运行与恢复

协调服务重启沿用原 domainID，按 D03 的配置校验、deferred 打开和监听后单次激活顺序取得新 coordinatorEpoch；每批写入仍检查代次，旧 RPC endpoint 也受门禁隔离。随后恢复未决命令、原准备期限/分配、候选、Core 快照/证据及运行待办；先核验资格与取消，不重置准备期限，不读取不存在的独立 Core prepare 日志。观察使用只读连接，同协调者附加连接显式复用可信代次。数据库/RPC 屏障不替代后续 Engine 停派发、Core 隔离及效果核验，也不承诺无停机主备切换。

schema 迁移记录版本并在启动前校验；不兼容或失败则停止服务，不半升级继续。启动不执行全库 foreign_key_check；需要时由运维安排独立完整巡检。采用 SQLite 一致备份方式，不能只复制正在写入的主文件而遗漏 WAL。原域继续的前提是持久接管事实未丢失；显式重置始终生成新 domainID。

恢复若可能回退已对外确认的提交，首版不得自动重启调度：先隔离旧节点和调用路径，将备份作为离线核对资料。备份中的 accepted 或缺少 execute 意图不能证明未执行，所有回退窗口可能影响的非终态均待核对；更换 domainID 也不能消除旧请求继续生效的可能。重新运行需要独立外部事实、真实幂等或能排除旧请求迟到效果的依据。此类灾难恢复不属于同库进程重启的自动恢复保证，首版运维验收须检查自动调度被阻止。

T24 的可信宿主工具 `harness/scripts/domain-ops.mjs` 使用 SQLite backup 保存协调库的 WAL 已提交状态及库内 ValueStore；显式列出的已停节点 spool 分别备份，业务外部资源不在其中。`restore` 仅向新目录生成离线副本，先持久保存数据库外的 `.restore-quarantine.json` 标记，再放入数据库。SQLiteStore 的所有可写构造方式在打开、迁移、认领前拒绝标记副本，因此正式 startCoordinator 也不能监听或启动调度；只读核对仍可用。工具不提供提升或解除隔离命令。它依赖可信文件系统/宿主保留标记和备份外的连续性记录，无法识别手工回拷且删除标记等任意历史回退。受控流程、信任边界与实测见 [OPERATIONS](OPERATIONS.md) 和 [T24](reports/t24-2026-11-05.md)。

首版不提供无停机高可用、多协调端并写或任意灾难下的零数据丢失。磁盘满、数据库不可写时不回成功，停止新增接管并保留可诊断状态。首版保留策略会增长存储，需记录数据库、工作积压、事实和历史规模，实施时观察容量，不预填吞吐成绩。

### 与已有证据的关系

| 内容 | 当前依据 | 正式交付仍需验证 |
| --- | --- | --- |
| Core 四态、受限恢复 | [Core](../../core/README.md) 与实验恢复桥 | 原入口拒绝活动快照、各交接 unknown/fencing、新 Harness 原子集成 |
| 身份、故障恢复、跨机调用 | [原型说明](../../test/v1/README.md) 与 [双环境报告](../../test/v1/reports/dual-host-2026-10-24.md) | 新公开入口、命令回执、不可变 frame、报告/观察、取消屏障及全部状态竞争 |
| 策略可替换性 | 已有装配与版本原型接缝 | 正式 Capacity/Policy/Binding 接入、固定策略授权、持久指标与查询 |

现有 70 项原型测试、76 项 Core 测试及双环境报告是历史证据，不视为本设计已实现。正式验收按 TASKS 的 V01–V40 执行，覆盖事务、真实进程、网络及不同主机；外部效果用独立资源或提供方记录核验。

T03 的启动激活、旧 endpoint 门禁与 SDK options 快照修订，证据见 [T03 复审修复记录](reports/t03-review-fixes-2026-10-26.md)。T04 方法绑定和策略 config 上限修订见 [T04 复审修复记录](reports/t04-review-fixes-2026-10-27.md)；两轮修复均不修改公开协议，业务接管与执行仍按后续任务实施。

本轮与 CONTRACT v0.4 同步：公开纯准备规范集中于 §4.4，内部实现有界轮次、独立 assignment、持久候选与显式重开；取消后未知效果默认由授权入口触发核对。主体范围采用本主体任务树与 managedPrincipalIDs，移除通用资源 ACL。Core 换代/缓存规则、effectiveCancellation 和 frame 原子激活集合已补齐；五模块、四态、祖先屏障、单库父子提交及高水位分页保持既定选择。确认前保留草案状态，后续改变公开保证时先更新契约或规格。
