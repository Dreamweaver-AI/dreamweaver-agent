# Agent 开发层内部设计

版本：v0.2；日期：2026-11-06。状态：开发实现已落地；支持范围与实测见 [VERIFICATION](VERIFICATION.md)。

依据 [SPEC v0.3](SPEC.md) 与 [CONTRACT v0.3](CONTRACT.md)。本文只规定机制、职责和实现选择，不另定义一套公开规则。已有 Harness v1 数据库、协议和五模块划分保持权威；本层不新建协调服务。C08.1 的模型人工重试是已识别的底层契约扩展前置项，已按先修订契约、再实现的顺序落地。

## D01. 模块和依赖

```text
package/
├── agent/
│   ├── src/
│   │   ├── app/               # 本地应用装配、精确授权、统一生命周期
│   │   ├── contract/          # Agent 类型、schema 子集、定义/结果校验
│   │   ├── definition/        # 纯定义、绑定编译、manifest、节点装配
│   │   ├── orchestration/     # Driver 编译和继续点编码
│   │   │   └── strategies/    # 默认工具循环；示例策略按需加入
│   │   └── client/            # Ref 句柄、等待与错误身份封装
│   └── test/
├── capacities/
│   ├── model/
│   │   ├── contract/          # 模型请求/结果/事件/支持范围
│   │   ├── providers/         # 配置解析、固定绑定、依赖创建
│   │   ├── adapters/          # 协议转换，不执行用户工具
│   │   ├── managed/           # Capacity 执行和只读核对
│   │   └── test/
│   ├── context/               # 小型可替换示例，不提前建生产算法库
│   ├── memory/                # 领域声明、存储/恢复/隔离示例
│   └── tools/                 # 实际需要的工具示例
├── Lab/                      # 公开事实导出和有限比较示例
├── examples/agent/           # 节点、独立调用者和进阶编排
└── doc/agent/
```

保持既有骨架，只在需要实现时添加文件。以上是职责目录，不强制每个目录建基类或独立 npm 包。

`/app` 位于宿主装配边界，组合 `/runtime`、`createAgentNode` 和 `createAgentClient`。它拥有协调器及两个 Session，负责失败清理与幂等关闭；授权来自 `prepare()` 的具体清单，不使用通配符。客户端 `/agent` 不反向依赖应用入口。应用对象直接提供原有 `AgentClient`，任务提交、请求身份和结果处理统一遵守 CONTRACT C10，不再包装第二套调用方法或业务结果异常。未知模型结果、任务去重、取消和持久恢复仍由原有实现裁决。默认装配配置见 CONTRACT C01.1。

依赖方向：

```mermaid
flowchart TD
  Caller[调用端 AgentClient] --> Public[Harness 公共 SDK]
  Node[Agent 节点装配] --> Driver[默认或自定义 Driver]
  Node --> Model[模型 Capacity 与 Provider]
  Node --> Caps[工具 / 上下文 / 记忆 Capacity]
  Driver --> Types[Harness 契约类型]
  Model --> Public
  Caps --> Public
  Public --> Runtime[既有 Harness 五模块]
  Lab[Lab 事实导出] --> Public
```

Harness 不依赖 agent、capacities、Lab。Agent 编排只使用领域契约，不引用供应商 SDK；Provider 不引用 Driver。共享 schema/数据转换限于公共契约层，禁止能力之间循环导入业务实现。

## D02. 包入口与调用端隔离

使用现有 package/package.json 增加 ./agent、./model 子路径；不修改仓库其他 packages，不另开一套工作区。实现任务同步扩充本目录 build/typecheck 的 include、文件发布列表和 consumer 检查。

/agent 的主入口导出 C01–C11 的工厂、错误类和类型；内部 compiler/continuation/哈希函数不公开。/model 导出模型契约类型，适配器和凭证解析器默认私有。调用端导入路径保持无模块级初始化副作用。

节点专属实现延迟加载，或在包内部独立模块由 createAgentNode 使用；仅导入 createAgentClient 不加载供应商 SDK。Provider 依赖按实际采用的包固定版本；纯调用方安装入口的验证包含“没有目标 Agent 模块、无模型凭证”的独立进程。若选择可选依赖，缺失时在节点装配明确报错，不能退回另一 Provider。

首版运行环境沿用 package 当前 Node 24。浏览器、移动端和不含 Node 能力的打包不在本次承诺；不因调用端隔离而自动宣称跨运行时兼容。

## D03. 定义编译和 manifest

编译分三步，均不执行业务 I/O：

1. **定义检查**：严格字段、schema 子集、Ref、别名、工具声明、策略工厂和限制。
2. **部署解析**：在宿主固定配置中解析 Provider、能力 contract/config、scope owner/grant、工具执行包装和代理目标。确认所需功能均 supported。
3. **生成**：固定模型/能力执行 Ref、配置、默认或自定义 Driver、强制策略、manifest 及本地注册计划。

内部核心记录：

| 记录 | 内容 | 归属 |
| --- | --- | --- |
| DefinedAgent | 冻结的声明 + 本地函数引用 | 节点内存 |
| ResolvedModelBinding | 协议/adapter Ref、地址、账户标识、model、revision、有效参数 | 非秘密部分可持久化 |
| CompiledCapacityBinding | 原实现 Ref、执行 Ref、领域 contract、schema/config、scope 选择 | manifest / Action config |
| DeploymentManifest | C04 列明的完整行为声明、有效绑定和所选策略 | prepare 部署清单 + 节点启动摘要 + 继续点 |
| SecretBinding | 凭证解析函数和 SDK 客户端生命周期 | 节点 DependencyBinding |

规范化仅处理受限 Json：对象键排序、数组顺序保持、数值遵循 Harness 规则；undefined/函数/accessor 不进入摘要。摘要用 SHA-256；它识别内容，不是授权签名。

先分别计算能力绑定摘要，再计算总 manifest 摘要，避免“执行 Ref 含 manifest 摘要，而 manifest 又含执行 Ref”的循环。执行 Ref 使用保留的 dw.generated.* ID 空间，version 来自绑定摘要；用户定义不得占用保留空间。原逻辑 Ref 一直保留在 manifest 中便于定位。digest 不包含秘密，但包含会改变目标/权限/语义的配置。

同 Agent Ref 的多节点部署不一致仍属于部署违规。第一份持久继续点可检测后续变化，不能覆盖初始化决策提交前的空窗；由 prepare 导出的发布清单比对各节点 manifest 防止该空窗。若将来需要强制全域定义登记，应单独扩展 Harness 注册协议，本轮不偷偷增加数据库表。

prepare 将同一编译结果投影为 AgentDeploymentPlan，不建立第二套编译器。精确列出 worker 注册 Ref、各 Agent 的业务目标 Ref 和模型人工重试候选 Ref；清单无凭证和函数，返回隔离副本。部署方据此准备协调端白名单，再以相同清单启动；委派链合并各目标清单。它不把原始工具 Ref 当执行 Ref，也不生成 dw.generated.* 前缀授权或自动授予全量 capacity 权限。根调用者调用 Agent 的权限不会自动授予其内部动作权限。

defineCapability 将带泛型依赖的 installation 包装为节点本地 InstalledCapability，私有注册表保存原类型匹配的 implementation/dependencies，避免把各种依赖强制赋值为 unknown 后发生参数类型冲突。该工厂不执行依赖创建，也不把函数放入 descriptor。

多个 Agent 复用同一工具/能力时，内部按执行 Ref 合并注册；只有同一安装对象或经过相同声明/绑定编译的同一实现才能合并。相同逻辑 Ref 却提供不同本地实现对象且无法确认一致时拒绝，不用函数 toString 判定等价。

## D04. 节点装配和授权

包装节点状态为 collecting → prepared → starting → running → stopping → stopped；prepare 或 starting 失败进入 failed。它仅描述本地装配，不取代 Core Run 状态。registerAgent/registerPolicy 仅允许 collecting；prepare 在 prepared 可重复且不重新编译，在其他非 collecting 状态拒绝。start 从 collecting 隐式 prepare，或使用 prepared 结果；重复 start、运行中修改和 failed 后复用拒绝 NODE_STATE_INVALID。collecting/prepared 的 stop 直接进入 stopped 并返回空剩余列表；已有底层节点的重复 stop、drain 超时和 interrupt 沿用 Harness 语义。

prepare 预检所有声明、绑定及所选策略的本地实现，但不声称完成服务端授权检查。start 使用冻结结果建立底层 HarnessNode，注册宿主与强制 policy、所有 Capacity 和 Driver，最后 node.start。注册失败丢弃该未启动节点；不依赖底层提供注册回滚。已经开始底层启动而响应未知时，不另建第二个同 nodeID 节点，按现有 stop/会话退出机制清理并报告原错误。

宿主先通过 registerPolicy 提供实现，再由 NodeOptions.policies 选择 Ref/config；SDK 强制 policy 同时登记并选用，用户不能移除。最终改写请求的目标 Ref、config、领域版本和 scope 与安装记录核对，之后做 schema 校验和 admission 授权；执行/核对再次检查。

现有 run.ts 从发起 Driver 节点保存的 NodeOptions.policies 固定准备策略，node.ts 的 admission 仅执行这份固定列表；execution/reconciliation 才叠加目标节点当前策略。因此三阶段保证以发起节点选择强制策略为前提，AgentNode 负责该装配。普通 Harness Driver 未选策略时，只承诺目标节点在实际执行/核对前拒绝越域或错误配置，不承诺它未消耗接管预算。所有执行这些 Ref 的节点仍必须安装同一强制校验；固定策略缺失即拒绝执行。首版不增加目标节点策略自动进入 admission 的协议。

### 可信作用域如何取得

当前公开 CapacityContext 没有 principalID/rootID，不能凭空读到。采用 C06 的静态主体机制：

1. createAgentNode 从认证 session 获得 domainID，从 scopeOwner/default 确定 owner。
2. 为 scoped binding 生成独立执行 Ref，将 owner/运行域或 grant 标识纳入绑定摘要。
3. 强制 HostPolicy 用**已有** PolicyContext 的真实 principalID 验证 owner；发起节点选择它并固定进请求后，在 admission、execution 和 reconciliation 检查，遵守上面的覆盖条件。
4. 包装器只在通过策略后调用实现；ResolvedScope.principalID 取已验证的 owner，runID 取 CapacityContext.runID。
5. namespace 对规范化的 [domainID, owner, kind, runID-or-grantNamespace] 编码，避免字符串分隔碰撞。存储层也使用该域作为键前缀/授权范围，不能只在日志中记录。
6. 每次能力访问固定作用域；请求内的 principalID、namespace、路径不能越过它。业务能力自行执行域内对象检查。

这用现有授权接缝实现首版隔离，不修改 Harness 上下文。它的成本是一个 scoped node/安装域对应一个 owner；暂不为任意来访主体自动生成动态授权。管理令牌权限与 scopeOwner 是两件事，不因为管理员能运行节点就把所有主体数据开放给模型。

## D05. Provider 适配和复用方案

第一批实现 OpenAI Responses 与 Anthropic Messages 两种协议；在同批或后续小步增加显式 OpenAI Chat Completions 兼容入口。C04 的协议枚举表示目标契约：实现缺少某协议时必须 VERSION_UNAVAILABLE，不宣称已支持。

复用基线见 [MODEL_PROVIDERS](MODEL_PROVIDERS.md)。选择顺序：

1. 优先评估成熟 Provider 包能否暴露完整工具调用、结束原因、必要专属状态、取消和零自动重试。
2. 可以满足时固定依赖版本，编写薄转换器；不要依赖整个 OpenCode 应用。
3. 被隐藏/丢失的必要语义采用官方 SDK 或小段可审计代码补齐；复制代码登记来源和许可证。
4. 任一路径不能禁止隐式重试、不能保留协议状态或自动运行托管工具时，不纳入首版。

准确包名/版本需在 AG02 的兼容性尖峰中依据实际可用包锁定，记录一个选择而不是让实现者同时维护三套后端。本轮已固定 ajv 8.20.0、openai 7.53.0、@anthropic-ai/sdk 1.6.0，详见来源记录。该决策不改变公共 ModelRequest/Result。

内部 adapter 只暴露以下角色：

```ts
interface Adapter {
  readonly ref: Ref;
  validate(binding: Json, request: ModelRequest): void; // 纯检查
  execute(request: ModelRequest, environment: AdapterEnvironment): Promise<ModelResult>;
  query?(evidence: Json, environment: AdapterEnvironment): Promise<Report<Reconciliation>>;
}
interface AdapterEnvironment {
  binding: Json;             // 固定非秘密参数
  credentials: unknown;      // 节点依赖，禁止序列化
  signal: AbortSignal;
  onEvent(event: ModelEvent): void;
}
```

execute 不运行本地工具，不包含 Agent 循环，不自行重试。query 不能再次提交模型生成请求。传输与 SDK client 由 DependencyBinding 创建/复用/释放，凭证解析可异步，但不在纯校验作业中进行。

供应商续接状态和每个 provider 内容块显式携带 adapter Ref 与 bindingDigest。模型包装器从固定绑定设置输出标记，并在请求派发前逐块校验；providerState=null 不免除内容块检查。上下文能力只保留标记，adapter 检查工具关联和续接兼容性；如果协议要求保留的条目被删除或重排，明确拒绝，而不是静默发出语义不同的请求。

没有接通真实供应商时，只能声明适配转换在受控响应上通过；A02/A05 的真实模型证据另列。模型名称由运行环境输入，文档不固定可能失效的型号。

## D06. 模型动作和未知结果

```mermaid
sequenceDiagram
  participant D as Driver
  participant H as Harness
  participant C as 模型 Capacity
  participant P as 供应商
  D->>H: dispatch 固定请求/继续点/等待
  H->>H: 持久提交 + execute intent
  H->>C: execute 原 Action/Attempt
  C->>P: 一次业务请求
  P-->>C: 进度 / 完整结果
  C-->>H: 最终 Report
  H->>H: 接纳并持久提交结果
  H->>D: 已提交 Fact
```

遵守 C08 的暂停政策。工具或模型异常处理保留阶段：未开始请求、可能已发送、完整结果已形成、报告已持久接管。阶段只辅助诊断，执行者的内存标记不能替代底层证据。

若供应商支持可靠结果查询，可把 responseID 等线索存检查点；检查点与外部完成并非跨库原子，查询线索也可能来不及保存。线索缺失时暂停，不从请求内容猜一个结果。完整报告先交现有节点持久报告机制；不新建另一套 Agent 报告队列。

编排只看到权威 Fact；流式增量通过 reportProgress 传递，不能触发 Action。流事件可能重复/中断/丢失，不承诺 exactly-once 或调用端重放。

默认模型异常不自动抛成确定业务失败；适配器只有识别到确定拒绝时才构造 AgentExecutionError/failed。网络断开、AbortError 和未知结构交给既有恢复/接纳机制。模型未知返回 unresolved，不借 read/retryable 自动重发。

### 人工风险重试的底层前置

当前 resolve.ts 的 safeRetryReport 只接受已完成 recheck-only 回合的 retryable 报告；管理员说明文字不能替代安全证明。C08.1 增加 allow_model_retry 分支和协调端精确 modelRetryTargets 白名单，保留原 allow_retry。AG02 先同步底层契约，AG03 再实现请求校验、管理准入、原核对报告关联及执行前复核；该分支现已实现，见 K2/K3 证据。

复用现有命令回执、operator_retry 工作项、一次性授权和 Action/Attempt 派发门禁，区分安全证明与显式风险接受的依据。批准来源绑定最近一次完成的 recheck-only/unresolved 报告及原命令，不以模型自报字段或客户端修改的 config 证明资格。认领和 execute intent 前复核当前管理权限、准确 Ref 白名单、取消和预算；同键重放不再授权，新的未知结果不继承旧批准。保留原请求、执行版本、executionCount 和迟到观察规则，不增加 Agent 私有队列或旁路执行入口。仅管理员明确批准才可能再次计费，普通恢复始终暂停。

## D07. 默认 Driver 与继续点

默认 Driver 是纯状态机，输入来自 AdvanceInput，输出使用既有 Decision。初始入口使用底层 start wake；持久后使用有版本的入口标记，例如 dw.agent.loop/1。

所有策略外包一层同样的初始化/恢复 Driver。第一次 advance 先 dispatch 保留 key 的纯初始化 Action（dw:init:0），input 是 manifest 摘要，config=null；同一次原子决策把完整 manifest 和摘要写入继续点信封。初始化 Capacity 是通用纯能力，只回显输入摘要，其执行 Ref 由 SDK 行为版本和固定 schema 的绑定摘要生成，不依赖总 manifest，以免构成摘要循环；可安全核对/重复执行，无供应商调用。包装 Driver 核对成功值与自身固定摘要相同后，才向业务 Driver 映射一次 start wake；后续继续点包裹/解包，不改业务 Fact 的身份。这样第一步直接 complete 的自定义策略也有持久定义依据。

初始化占一个根动作预算，并使业务初始推进多一个 frame；部署/示例必须计入这一成本。若预算不足，沿 Harness 限制处理，不绕过初始化。初始化失败或等待超时不得开始业务。包装层每次执行前校验 manifest，并禁止业务策略使用 dw: 保留动作 key；不一致抛出校验异常，由底层阻塞。该机制没有新的数据库表或直接写继续点接口。

保留初始化 Action 的原因是现有 complete 不提交新继续点，dispatch 又要求非空 wait；它使首步直接完成的策略也具有固定定义依据。初始化包装只实现一次，由 AG04 交付，默认策略与替代策略共同复用。

继续点最少保存：

```text
schemaVersion / manifest / manifestDigest
phase / modelRound
transcript / providerState
contextStage / currentContext
pendingActions: [key, purpose, modelCallID-or-null]
knownUsage / missingUsageActions
```

pendingActions 只保存关联元数据，不再把大 Action 快照嵌入。Fact 按 key 关联，按策略顺序消费，忽略未经当前等待绑定的事实。frame 再求值不增加 modelRound，不产生新随机身份；成功消费模型事实后才移动阶段。

默认 bounded transcript 确实会随多轮在检查点重复保存，最坏累计空间可能平方增长；C02/C05 的显式字节和轮数上限把它限制在可控范围。不要宣称已经做了历史全链路去重。需要大历史的策略使用能力自有存储和固定引用，只保存当前必要窗口；不直接引用 Harness 私有 ValueStore。

每个动作、继续点、模型请求及报告均通过 Harness 现有大小限制。上层限制不能覆盖底层更小上限。启动可检查静态 manifest 是否已超限；运行时按实际待提交的完整封装检查，超限给出可诊断失败。不能为了例子放宽整个协调端配额或启用测试 v4。CPU/内存不保证无限可用，大消息不得同步重复编码多遍。

默认模型请求采用完整的本轮上下文；只在明确使用同一 binding 的 providerState 时允许协议续接。tool-calls 的全批语法/工具 schema 检查完成后才输出 dispatch。各工具实际执行前仍独立接受 Harness 最终校验/授权；全批预检不是多工具效果事务。

先按 Fact.outcome 分支，再解析成功值：默认模型/context 的 failed 原样结束 Run，工具的 failed 才转换为错误 tool-result；OUTPUT_VALIDATION_FAILED 同样属于已确定失败。取消、超时和初始化失败按 C05 处理；blocked 或非法报告没有可消费的正常结果，不能通过解包异常发明业务失败。该默认失败映射不强加给自定义策略。

自定义 StrategyDefinition.create 接收固定环境，可自行组织模型、内部能力、验证和子 Agent。输入输出 validator 属于该 Driver；其错误遵循底层规则。示例只用小状态机证明替代编排，无需先造流程 DSL。

## D08. 上下文/记忆接缝与数据所有权

选择两种最小但真实不同的接入例：

- context：原样上下文与按配置选择近期完整消息组两种实现；后者不得截断工具调用/结果配对或协议必需 provider 块。无法保留则报不兼容。
- memory：同一示例领域契约，候选为受作用域限制的追加文件日志、SQLite 记录或下述实质不同配置。所选方案均验证固定 revision 读取和 actionID 幂等写入，不把内存 Map 声称可跨进程恢复。数据在示例私有目录，非 Harness 数据库。
- 一个自定义策略：读取记忆 → 组装上下文 → 模型 → 写入经验 → 完成；写入成功与否是否影响任务成功由策略明确决定。
- 更换绑定/config 产生新 Agent 版本；示例分别运行比较，不在活动 Run 中修改策略或自动迁移旧存储。

文件日志和 SQLite 是候选验证路径，不要求同时建设两个完整后端。允许选择两种实质不同的持久实现或配置，共用最小存储适配代码；必须展示可区分的绑定、输入输出/策略行为、跨进程恢复及替换，不能只换名字或目录冒充第二种实现。它们不是默认必须安装的组件，也不指定未来 memory CRUD 标准。示例声明自己的领域 schema/ref；独立引用 resolver 必须核验 C06 字段。

读取返回已提交的内容/固定引用；故障后优先消费原 Fact，不再查询“最新”。文件写入/SQLite 更新如在效果与报告之间崩溃，用自身持久 actionID 记录或可靠资源核验 reconcile。保存能力数据与 Harness 结果仍不是一个事务。

引用保留由能力实现/宿主配置负责。本轮不增加跨库自动 GC；实验报告必须说明保留期限与清理前提。恢复依据缺失归为可诊断阻塞，不能当空记忆继续。记忆遗忘与运行审计删除分别讨论。

## D09. 调用端等待与错误

AgentClient 包装注入的 HarnessClient，不接管 Session 生命周期，不保存凭证。RunHandle 仅保存 runID 和已知创建 requestKey。原键由调用方先持久保存；句柄丢失时从原请求键或 Run ID 恢复。

wait 实现为可中止的有界轮询，沿 C10 顺序处理。除 Run.blocked 外检查当前等待动作是必要的：现有 Action 可以阻塞而 Run 仍挂起等待。只枚举当前 wait 所需键，分页期间受剩余期限约束；若大量无关历史导致扫描慢，记录为后续查询优化，不新增私有 SQL 捷径。

分页观察不能产生原子快照。发现阻塞后复查 Run 的 revision/wait，必要时重新获取相关动作或下一轮再确认；返回已观察的证据，不保证瞬时不变。终态优先，取消后的待核对 Action 不让已终结 Run 永远等待。

首版只观察当前 Run 和直接等待动作。kind=agent 的 remoteRunID 是子树诊断入口，子 Run 的 blocked 不自动成为父 Action.blocked；委派示例单独查询子 Run，明确父 wait 可能超时。此范围不通过递归全树轮询扩大，也不把 timeout 解释为没有阻塞。

本地时钟使用单调时间；正期限的计时器和每次 RPC 共享总等待期限，signal 监听在完成/错误时移除。timeout=0 使用 C10 的单次探测模式和 5000 ms RPC 上限；该次传输失败或 uncertain 仍抛错。正期限内只读查询的 uncertain 按 C10 有界重查，失败后走原可中止休眠和退避，不忙循环、不递归调用 wait；分页 uncertain 丢弃本轮已收集阻塞，下一轮从 Run 查询开始。其他传输错误不在循环内重试。底层关闭可能先表现为 uncertain，后续明确关闭错误即停止，不新增 Harness 接口。

AgentClientError 保留 operation/phase/原键/已知 runID/cause；不改变 HarnessError.info。提交之后查询失败必须还能指向原 Run。invoke 不能因等待出错重新 submit；cancel 不能复用创建键。

## D10. 委派和实验记录

delegate 只构造固定目标的 agent Action，复用 Harness 对父子 Run、预算、取消、重复和乱序结果的处理。示例不增加消息总线、inbox、独立重试表或线程抽象；目标版本缺失走现有阻塞。

Lab 首版只做小型导出/比较：公开查询分页获取 Run、Action、观察和历史，输出任务集版本、Agent/策略/模型/能力 manifest、预算、结果、用量及未知项。不要依赖数据库表名或用后台指标覆盖权威结果。未计费/未观察到用量不是零费用。

部署采用仍使用 Harness Self-Evolution 的受控版本指针；Lab 不自动修改指针。不实现优化算法、自动训练或动态发布。

## D11. 既有代码接缝与修改边界

| 已有接缝 | 新层如何使用 | 本轮是否计划改变其语义 |
| --- | --- | --- |
| harness/src/index.ts 公共 SDK | import type、connect/session/client/node | 否 |
| contract/types.ts AgentDriver / Decision | 编译默认/自定义策略 | 否 |
| CapacityDefinition / DependencyBinding | 包装模型、工具和 scoped 能力 | 否 |
| HostPolicy / PolicyContext | 固定配置核对与 owner 授权 | 否 |
| requestCancel / getCommand / getRunByRequestKey | 保留身份的便捷层 | 否 |
| listActions / getAction / getHistory | 阻塞定位与实验导出 | 否 |
| admin.resolveAction / ActionResolution | 保留原 allow_retry；增加 C08.1 的模型风险授权分支及协调端白名单 | 是，AG02 修订底层契约，AG03 已实施 |
| admin.adoptVersion | 版本采用与回退 | 否 |
| package 的 exports/build/test 配置 | 增加新子路径与按需检查命令 | 是，仅装配配置 |

C08.1 是本方案已识别的唯一底层语义扩展；只增加显式人工授权条件，不改变默认未知结果暂停。其他新增底层需求仍须先提出最小契约变更及受影响任务，不能顺手拓宽 Core 或私有协议。大小限制、取消、租约和报告路径沿用现有底座；Agent 编排、作用域和委派不直接访问私有表。

## D12. 验证策略与已知限制

验证统一复用 [TASKS 第 4 节](TASKS.md) 的 K1–K4：最小 SDK 闭环、身份与恢复、授权与绑定、扩展接缝。设计中的校验规则和分支描述不自动成为独立测试项；不为每个模块、字段、状态和错误码建立细小测试。

静态类型和源码审查先行；只有核心运行保证或静态无法判断的具体风险才新增测试。改包导出复用最小 consumer，改 Harness 运行其受影响回归；阶段出口复用已有证据，按仓库要求做必要的最终集成检查。示例兼作验证入口，不另造同功能套件，不复制 Harness 已有故障矩阵。

明确限制：首版仍是受限 Json；默认 transcript 有界；模型费用非严格可控；客户端进度暂不流式；作用域采用静态 owner/grant；同 Ref 全域代码一致由部署保障；没有自动引用 GC；提供方权重不确定。它们是评审可见的范围，不是隐藏的保证。
