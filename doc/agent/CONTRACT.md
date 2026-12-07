# Agent 开发层接入契约

版本：v0.3；日期：2026-11-06。状态：**开发实现已落地，尚未冻结为稳定发布 API**。实际支持范围和证据见 [VERIFICATION](VERIFICATION.md)。

依据 [SPEC v0.3](SPEC.md)。本文是新增 Agent 层公开语义的唯一来源；[Harness CONTRACT](../v1/CONTRACT.md) 仍定义已存在的底层提交、授权、取消与恢复。C08.1 的模型人工重试已同步底层契约并实现，仍不能用便捷封装绕过现有门禁。具体机制见 [DESIGN](DESIGN.md)，验收见 [TASKS](TASKS.md)。

## C01. 接入面与发布边界

| 接入方 | 入口 | 责任 |
| --- | --- | --- |
| Agent 开发者 | defineAgent、defineTool、策略工厂 | 定义行为、能力选择与调用顺序 |
| 本地应用开发者 | createAgentApp（`/app`） | 提供 Agent 和模型配置，由 SDK 管理本地部署生命周期 |
| 部署宿主 | createAgentNode | 供应商、凭证、能力实现、授权、节点生命周期 |
| 调用者 | createAgentClient | 仅凭 Agent Ref 提交、等待、查询、取消 |
| 能力开发者 | defineCapability / CapabilityInstallation | 配置与领域契约、执行、依赖及核对 |
| 实验人员 | Run / Action / History 的已有查询 | 关联定义、结果、用量和实验依据 |

首版以 `@dreamweaver_ai/agent@0.1.0` 发布单个 npm 包，根入口提供 Agent API；模型适配契约放在 `@dreamweaver_ai/agent/model`，底层 Harness API 通过 `@dreamweaver_ai/agent/harness` 提供。Agent、Harness 和 Core 一起分发，不改变 package/agent、package/harness、package/core、package/capacities/model 的目录归属，不另建 workspace。

调用者导入 Agent 根入口不得初始化模型客户端、加载目标 Agent 定义或读取模型凭证。只用 HarnessClient 的调用端不依赖节点适配器运行。入口、构建和依赖隔离由实现任务验收；完整可运行入口见 examples/agent/README.md。

以下代码块共同描述类型边界。Json、Ref、VersionSelector、Issue、RunView、Outcome、Report、CapacityResult、Reconciliation、AgentDriver、AdvanceInput、Decision、CapacityContext、DependencyBinding、HostPolicy、HarnessSession、HarnessClient、NodeOptions、NodeStopResult、RunLimits、CallOptions、ErrorInfo 均复用已有 Harness 类型。C08.1 的联合分支现由 Harness 导出。

### C01.1 本地应用便捷入口

`@dreamweaver_ai/agent/app` 导出 `createAgentApp` 和应用配置类型。它组合既有协调器、AgentNode 和 AgentClient，不另建调用协议、调度或恢复引擎。适用于单个可信本地应用；多用户授权、远程节点、自定义宿主策略使用既有底层入口。

- `createAgentApp({ agent, ... })` 在成功返回前完成协调器恢复、精确授权和执行节点启动；失败时清理已创建资源。`additionalAgents` 安装协作 Agent，声明的委派目标必须全部安装。
- 默认在当前工作目录的 `.dreamweaver` 保存 `harness.sqlite` 和报告队列，自动创建目录；默认 4 个 Run / 4 个 Action 并发，报告队列逻辑上限 64 MiB。只监听本机回环地址和可用端口，不允许覆盖认证或增加模型风险重试白名单。身份在同一数据目录内稳定，访问令牌仅本进程持有。
- App Provider 的 `revision` 默认为 `"1"`；模型默认文本支持、其他特性不支持。工具需要显式声明 `features.tools: "supported"`。账户标识、协议、凭证和型号保持显式配置；底层 `ProviderConfiguration` 规则不变。
- `app.client` 是 C10 定义的原有 `AgentClient`。通过 `app.client.agent(ref)` 取得 `AgentHandle`，使用 `start({ requestKey, input, limits? })` 或 `invoke(...)`；调用方显式提供并保存请求键，应用层不生成业务请求键。
- `invoke/wait` 按 C10 返回完整 `WaitResult`：completed 下保留 succeeded/failed/cancelled，blocked 和 timeout 保留原结构；提交、查询和等待中止异常沿用 `AgentClientError`。应用对象仅提供 `dataDirectory`、`client` 和 `close()`，不增加第二套提交或结果处理接口。
- 等待默认 60 秒。超时/中止仅结束等待，不自动取消、重提或批准重试。提交异常保留已知请求键；不知道任务是否已创建时不得更换请求键重试。进程重启后可通过 `app.client.run(runID)` 继续查询，显式取消沿用独立取消请求键。
- `app.close()` 可重复调用，按执行节点 Session、调用 Session、协调器的顺序关闭；保留数据和任务，不等同业务取消。返回 `NodeStopResult`，未能在底层期限内停止的本地执行通过 `stopped: false` 及剩余 ID 表达。

配置类型见 `agent/src/app/types.ts`，可复制的三文件应用模板见 `templates/agent-app/`。改变 Agent 行为与绑定仍遵守固定版本和 manifest 规则。

## C02. Agent 定义

```ts
type JsonSchema = { [key: string]: Json };

interface ModelSelection {
  provider: string;
  name: string;
  parameters?: { temperature?: number; maxOutputTokens?: number; stop?: string[] };
  providerOptions?: { [key: string]: Json };
}
interface CapabilityBinding {
  ref: Ref;
  contract: Ref;                 // 领域输入输出契约，不是实现 Ref
  config?: Json;                 // 省略规范化为 null
  scope?: { kind: "run" } | { kind: "grant"; name: string };
}
interface AgentDefinitionOptions {
  ref: Ref;
  instructions?: string;        // 默认 ""
  model?: ModelSelection;       // 默认策略必需；自定义策略可不用模型
  tools?: ToolDefinition[];
  capabilities?: Record<string, CapabilityBinding>;
  context?: string[];           // capabilities 的别名，按顺序调用
  delegates?: Record<string, Ref>;
  strategy?: StrategyDefinition;
  limits?: {
    maxModelCalls?: number;      // 默认 16，已提交的逻辑模型 Action 数
    maxToolCallsPerRound?: number; // 默认 8
    maxTranscriptBytes?: number; // 默认 65536，规范化 JSON 的 UTF-8 字节数
  };
}
interface AgentDefinition {
  readonly ref: Ref;
  readonly descriptor: Json;    // 可序列化的行为声明；无函数、秘密
}
declare function defineAgent(options: AgentDefinitionOptions): AgentDefinition;
```

1. 使用 `ref.id/version`，不再另设 name/version 映射。AgentDefinition 是由工厂创建的节点本地定义，内部可持有函数；不可将整个对象当传输 DTO。
2. 默认输入是非空字符串；默认成功输出为 C07 的 AgentAnswer。自定义策略通过自身 Driver 校验输入/输出，可使用任意受限 Json。
3. 未知字段、重复工具名、重复别名、context 引用不存在或领域契约不匹配，均在装配前拒绝。不默默接收尚未实现的 `memory` 等快捷字段。
4. capabilities 可绑定任意用途，别名不具有权限或自动执行语义。context 是默认策略明确支持的自动调用入口；其他能力由自定义策略决定何时使用。后续 memory.working/session 等快捷配置可翻译到这一绑定层，不需要把四种用途冻结为内核分类。
5. schema、指令、限制、工具和策略 Ref、绑定配置、模型参数均属于行为定义。修改需新 Agent 版本。函数源码一致性由部署方保证，不承诺通过 JSON 摘要检测任意闭包变化。
6. defineAgent 只做纯校验和复制，不调用模型、存储或网络。注册、启动与运行是不同阶段。定义/宿主非秘密配置采用隔离副本，外部修改原对象或 descriptor 不得改变运行行为；凭证解析函数的刷新不改变非秘密绑定。所有计数/字节上限必须为正安全整数。
7. 便捷层不开放每次 submit 覆盖模型、指令、记忆策略等行为配置。每次任务的业务数据放 input，运行预算放 limits。后续如需行为覆盖必须引入显式版本/固定规则。

## C03. 工具、能力声明与装配

```ts
type Effect =
  | { kind: "read" }
  | { kind: "idempotent"; guarantee: string }
  | { kind: "external" };

interface ToolDefinition {
  ref: Ref;
  name: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  effect: Effect;
  execute(input: Json, ctx: CapacityContext): Promise<Json>;
  reconcile?(input: Json, ctx: CapacityContext): Promise<Report<Reconciliation>>;
}
declare function defineTool(definition: ToolDefinition): ToolDefinition;

interface CapabilityDescriptor {
  ref: Ref;
  contract: Ref;
  configSchema: JsonSchema;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  effect: Effect;
  scope: "none" | "required";
}
interface ResolvedScope {
  domainID: string;
  principalID: string;
  namespace: string;
  runID: string;
}
interface CapabilityExecutionContext<TDeps> extends CapacityContext<TDeps> {
  scope: ResolvedScope | null;
}
interface CapabilityImplementation<TDeps> {
  execute(input: Json, ctx: CapabilityExecutionContext<TDeps>): Promise<Report<CapacityResult>>;
  reconcile?(input: Json, ctx: CapabilityExecutionContext<TDeps>): Promise<Report<Reconciliation>>;
}
interface CapabilityInstallation<TDeps = unknown> {
  descriptor: CapabilityDescriptor;
  implementation: CapabilityImplementation<TDeps>;
  dependencies: DependencyBinding<TDeps>;
}
interface InstalledCapability {
  readonly descriptor: CapabilityDescriptor;
}
declare function defineCapability<TDeps>(installation: CapabilityInstallation<TDeps>): InstalledCapability;
```

schema 首版采用 JSON Schema 2020-12 的受限子集：type、properties、required、additionalProperties（布尔）、items（单 schema）、enum、const、anyOf、oneOf、minimum、maximum、exclusiveMinimum、exclusiveMaximum、minLength、maxLength、minItems、maxItems、description。type 接受标准七类名称（含 integer）及其不重复数组；未指定 additionalProperties 保持标准的允许语义。禁止 $ref、执行型扩展和隐式类型转换；未支持关键字在定义时拒绝。整值仍须满足 Harness 的 Json 和大小限制。模型协议无法表达某个 schema 时，明确报不支持，不删约束；提供方约束不能代替本地输出校验。API 定义对象的未知字段拒绝与业务 schema 是否允许额外属性是两层不同规则。

工具名限定 ASCII 字母开头、后接字母/数字/下划线/连字符，总长 1–64；同一 Agent 内唯一。工具包装为 Capacity：execute 的 Json 返回转为 succeeded 报告，保留工具 Ref 和调用身份依据。明确业务失败可抛出 C09 的 AgentExecutionError；未知异常不得伪装成“未执行”。需要复杂报告、检查点证据或多操作领域接口时使用 CapabilityInstallation。

Effect 是实现者必须履行的声明，不是跳过核验的开关：

| 声明 | 未知效果后的处理 |
| --- | --- |
| read | 仅真正无业务写入、允许重新读取的操作可用；生成有依据的 retryable，仍受 Harness 次数/资格限制。新的读取结果不冒充旧已提交结果 |
| idempotent | 必须提供 reconcile；execute 使用 ctx.actionID 作为稳定业务幂等键，并由实现确认服务真实支持；guarantee 只是说明，不能替代证据 |
| external | reconcile 可缺省，缺省即未知时暂停核对；不能自动重执行 |
| 模型请求 | 单独遵守 C08；不得声明为 read 以绕过重复计费边界 |

有状态记忆能力使用 scope=required；实现只在受信任节点运行，不把插件当沙箱安全边界。能力可使用自己的数据库，不得读取 Harness 私有表。不同领域以 contract Ref + schema 区分，不强制统一成 read/write/search/forget；组合策略必须声明自己接受的领域契约。read 提供了 reconcile 时优先使用它；缺省时才生成无业务写入的重读依据。声明 read 也表示宿主接受该读取可能重复产生的服务开销，模型请求不允许使用此捷径。

scope=required 的绑定省略 scope 时规范化为 `{ kind: "run" }`；scope=none 时不得指定 scope，执行上下文的 scope 为 null。config 省略后仍以 null 通过 configSchema 校验，不隐式填充业务默认值。

## C04. 节点配置与版本固定

```ts
interface ProviderConfiguration {
  revision: string;
  protocol: "openai-responses" | "anthropic-messages" | "openai-chat-completions";
  baseURL?: string;
  allowInsecureHTTP?: boolean;   // 仅严格为 true 时允许显式 HTTP 地址
  accountIdentity: string;       // 非秘密的账户/租户标识
  apiKey: string | (() => string | Promise<string>);
  models: Record<string, {
    features: ModelFeatures;
    parameters?: ModelSelection["parameters"];
    providerOptions?: { [key: string]: Json };
  }>;
}
interface ScopeGrant {
  namespace: string;            // 宿主批准的固定数据域
}
interface AgentNodeOptions {
  node: NodeOptions;
  providers?: Record<string, ProviderConfiguration>;
  capabilities?: InstalledCapability[];
  scopeOwner?: string;          // 默认 session.binding.principalID
  grants?: Record<string, ScopeGrant>;
}
interface DeploymentDefinition {
  kind: "agent" | "capacity";
  ref: Ref;
}
interface AgentDeploymentPlan {
  agents: {
    ref: Ref;
    manifest: Json;
    manifestDigest: string;
    businessDefinitions: DeploymentDefinition[];
  }[];
  workerDefinitions: { kind: "agent" | "capacity" | "policy"; ref: Ref }[];
  modelRetryTargets: Ref[];       // 可供宿主审阅的模型执行 Ref；不自动授权
}
interface AgentNode {
  registerAgent(definition: AgentDefinition): void;
  registerPolicy(policy: HostPolicy): void;
  prepare(): AgentDeploymentPlan;
  start(): Promise<void>;
  stop(options: { mode: "drain" | "interrupt"; timeoutMs: number }): Promise<NodeStopResult>;
}
declare function createAgentNode(session: HarnessSession, options: AgentNodeOptions): AgentNode;
```

Provider 的模型必须在宿主 models 中显式列出支持范围；未知模型不猜测特性。内置协议可提供常用 baseURL，但有效地址必须纳入绑定描述。请求参数优先级为适配器固定默认 → 宿主模型配置 → Agent 配置；顶层逐字段覆盖，providerOptions 顶层键逐项覆盖，不做递归深合并。未知参数、禁止的凭证/模型/工具覆盖字段拒绝。`allowInsecureHTTP` 只控制装配准入：省略或 `false` 时拒绝 HTTP 地址，只有严格为 `true` 才允许；它不进入模型绑定、摘要或供应商请求。提供该字段时必须为 boolean，非法配置在解析凭证、创建 SDK 或发送请求之前拒绝。

registerAgent/registerPolicy 只向本地待装配集合登记；同类型同 Ref 重复登记直接 DUPLICATE_DEFINITION，不比较函数是否等价。node.policies 选择宿主策略的 Ref/config，实现须通过 registerPolicy 登记在该包装节点。SDK 自动登记并选择强制策略，宿主不得占用其保留 Ref 或移除它。每个 Agent 的强制策略把该 Agent 的 Ref 纳入身份，因此相同门禁不会共用一个 Ref。manifest 只固定这份策略。节点用 `dw.agent.subject` 记录策略归属；任务持久化时只写入该 Agent 的策略和宿主策略。执行和核对仍在目标节点运行全部已登记门禁：门禁只约束自己覆盖的目标，并校验 owner 与 config。普通 Driver 没有带上 SDK 策略时，这条目标侧校验仍然生效。

prepare 同步完成纯编译并冻结装配集合，不访问网络、解析凭证或创建依赖；首次成功后进入 prepared，在 prepared 状态再次调用返回同一编译结果的隔离副本。prepare 后不再接受注册；starting/running/stopping/stopped/failed 状态调用 prepare 或重复 start 均拒绝 NODE_STATE_INVALID。start 在尚未准备时先调用 prepare，再创建/注册底层节点；纯预检失败或后半段注册失败均进入 failed，宿主修正后重新创建，不依赖底层注册回滚。collecting/prepared 的 stop 直接停止并返回空剩余列表；已经创建底层节点时沿用其 stop/超时/重复关闭语义。prepare 只能证明本地装配一致，不能证明协调端已授予权限或服务可达。

部署方在节点注册前取得 AgentDeploymentPlan，据此配置准确白名单：workerDefinitions 用于 worker 登记/执行；各 Agent 的 businessDefinitions 包含自身、初始化及实际模型/工具/能力执行 Ref、显式委派目标，用于原业务主体的提交及查询权限。委派目标的内部动作还需合并目标部署清单；自定义策略只能使用其声明的能力和 delegates，清单不猜测任意函数中的外部 Ref。诊断至少需要 client.getRun、client.listActions、client.getAction，响应不明核对另需 client.getCommand、client.getRunByRequestKey；提交/取消按实际使用授予。清单不签发凭证、不更新协调端授权，调用端仍只持有 Agent Ref 和 Harness 凭证。现有白名单不支持 dw.generated.* 前缀匹配，不以放开所有 capacity 替代这一步。

编译产物包含不可变 manifest：Agent Ref、指令、策略 Ref、SDK 行为版本、工具名称/描述/效果声明、context 顺序、delegates、能力别名与各原始/执行 Ref、领域契约及 schema 摘要、provider ID/model 名称/协议/适配器版本/provider revision/地址/账户身份/特性声明、有效参数与 providerOptions、能力配置和解析后的 owner/grant、限制，以及所选宿主策略 Ref/config/顺序。凭证和实例不进入 manifest。先由各能力的完整非秘密绑定生成执行 Ref，再计算总 manifest 摘要；不让执行 Ref 反向依赖含有自身的总摘要。相同显示 provider ID 的不同绑定不能占用同一执行版本。

同 Agent Ref 必须在各节点部署相同编译 manifest。SDK 在调用业务 Driver 前，以一个受管理的纯初始化 Action 和继续点原子固定 manifest；每个 Run 占用一个动作名额，并有相应 frame 开销。该步骤也适用于第一步直接 complete 的自定义策略。后续 frame 比较摘要，不一致不继续业务派发。首份初始化决策提交前的一致性仍是部署约束，不能谎称已有跨节点注册一致性检测。prepare 的部署清单与宿主启动记录提供相同 manifest 供核对。

旧 Agent/策略、执行 Ref/实现、固定 HostPolicy 和非秘密绑定需保留至使用它们的 Run 终结且关联 Action 核对结束；一次模型 Action 结束不代表同 Run 后续轮次不再需要旧绑定。凭证轮换可以重新解析 secret，但不得静默换账户、地址、协议或模型；发生这些变化创建新 provider revision 和 Agent 版本。旧绑定缺失沿用 VERSION_UNAVAILABLE 阻塞，不能回落到最新版。

## C05. 编排扩展与默认策略

```ts
interface StrategyEnvironment {
  agent: Ref;
  manifest: Json;
  model: Ref | null;
  capabilities: Record<string, {
    target: Ref; contract: Ref; config: Json;
  }>;
  tools: Record<string, { target: Ref; config: Json }>;
  delegates: Record<string, Ref>;
}
interface StrategyDefinition {
  ref: Ref;
  create(environment: StrategyEnvironment): AgentDriver;
}
```

create 是同步纯工厂，返回 Driver 的 ref 必须等于 environment.agent。advance 只能读取输入与固定环境，不做 I/O、取随机数/时间构造动作身份或修改共享状态。重求值必须产生相同决策；不把 async 调用栈当继续点。SDK 包装层负责 manifest 初始化及继续点信封，业务 Driver 只看到自己的原始继续点与 wake。自定义策略可完全替代默认循环，但仍受底层资格、预算、输出校验和取消规则约束。

默认策略按以下状态推进；一轮表示一次逻辑模型 Action：

| 当前阶段 | 动作与后续 |
| --- | --- |
| 起始 | 校验字符串输入，构建用户消息和固定 manifest |
| 准备上下文 | 若配置 context，按别名顺序分别派发能力；前一步已提交结果作为后一步输入；无 context 时直接使用当前消息 |
| 模型 | 派发固定模型 Capacity，等待确定结果 |
| 模型完成 | stop 且无工具 → AgentAnswer；tool-calls → 校验全批工具名、参数、ID 唯一性及数量 |
| 工具 | 全批预检通过后并发派发独立 Action；按模型原顺序组装已提交结果，再进入下一轮 |
| 停止 | 返回 complete，remainingActions=cancel；终态竞争仍由 Harness 裁定 |

上下文能力不获准改写 instructions、工具清单、模型绑定或权限。默认策略不截断消息、不自动摘要；消息/供应商状态累计超过 maxTranscriptBytes 时以 AGENT_CONTEXT_LIMIT 业务失败结束。该默认只服务有界任务，不作为大历史存储方案。可替换策略通过能力返回的固定引用处理长任务。

Action key 由阶段、轮次、序号确定，如 model:0、context:0:0、tool:0:0；不能直接把不受限的供应商 ID 当 key。继续点持久记录供应商 call ID 与 key 的对应关系。模型结果必须完整持久提交后才派发工具。

| 情况 | 默认行为 |
| --- | --- |
| 模型/context Action 的确定 failed | 原样保留 Issue，complete 为 Run failed，取消剩余动作；不继续请求模型，包括 OUTPUT_VALIDATION_FAILED |
| 工具 Action 的确定 failed | 作为带错误标记的 tool-result 回给模型；下一轮仍受上限约束，包括 OUTPUT_VALIDATION_FAILED；不代表工具没有副作用 |
| 任一阶段的未知效果/版本缺失 | 等待并暴露阻塞，不制造业务失败结果；尚无确定 Fact 时不推进阶段 |
| 未知工具、重复 call ID、参数/schema 无效、超量调用 | 整批不派发，以 AGENT_INVALID_TOOL_CALL 失败；首版不自动修正参数 |
| 模型 refusal / incomplete | 分别 MODEL_REFUSED / MODEL_INCOMPLETE 失败，不把部分文字当成功 |
| 达到模型轮数 | 派发下一次模型前以 AGENT_MODEL_LIMIT 失败 |
| 当前等待超时 | 不重建原 Action；默认以 AGENT_WAIT_TIMEOUT 结束，并请求取消剩余动作 |
| 子动作取消 | 非 Run 整体取消场景以 AGENT_ACTION_CANCELLED 失败；不编造正常工具输出 |
| 非法 Driver 决策/manifest 不一致 | 使用底层阻塞/校验机制；不得尝试模型“修好”基础设施错误 |

上述失败转换针对已提交 Fact，不将非法报告或普通异常当作确定失败。共用初始化包装在收到 failed 时原样结束、收到 cancelled 时以 AGENT_ACTION_CANCELLED 结束、等待超时时以 AGENT_WAIT_TIMEOUT 结束，均取消剩余动作且不调用业务 Driver；初始化成功值必须匹配固定摘要。业务开始后，自定义策略自行处理自己的 Fact，不强制采用默认策略的失败转换。

默认工具循环本身不解释委派工具；首版通过自定义策略的 kind=agent Action 展示显式委派。若要让模型自主委派，后续增加受约束的策略或工具，不默认授予任意 Agent 调用权限。

## C06. 上下文、记忆、可信作用域与引用

默认 context 插槽接受领域契约 `{ id: "dw.context.messages", version: "1" }`：

```ts
interface ContextRequest {
  task: string;
  messages: ModelMessage[];
  maxOutputBytes: number;
}
interface ContextResult {
  messages: ModelMessage[];
  sources: ContentReference[];
}
interface ContentReference {
  resolver: Ref;                 // 解析能力及固定版本
  scope: string;                 // 不透明数据域标识，不是权限
  key: string;
  revision: string;
  sha256: string;
  mediaType: string;
  bytes: number;
}
```

context 输出只能含可用的 user/assistant/tool 历史，不含新的 system 指令；工具关联完整性仍需验证。返回的 messages 在本轮作为确定模型输入，不自动覆盖策略持有的原始历史。下轮重新调用 context 是新动作，不是恢复重取。sources 记录依据；默认模型适配器不会自动解析引用或访问任意 URL。

ContentReference 是可选的数据引用协议，不承诺通用内容存储已实现。使用它的自定义策略必须显式派发 resolver 能力，验证 scope、revision、字节数和摘要后采用内容；内容不可用或不符时暂停核对，不能读取最新版替代。存储实现负责保留被活动任务引用的数据，至少持续到任务终结且关联 Action 的核对结束；提前删除需显式运维处置并接受原任务无法继续。首版不提供自动跨库引用计数或 GC。

记忆领域契约由具体能力声明，首版以两种轻量实现/配置证明选择、调用时机、替换和原结果复用，不实现生产级图/向量/摘要算法。用户后续自定义接入复用这些边界，不要求所有记忆支持同一 CRUD。

**首版授权采用静态宿主绑定，避免伪造主体：**

- 每个 AgentNode 选定一个 scopeOwner；scope=required 的能力包装实例仅服务该主体。强制 HostPolicy 使用真实 PolicyContext.principalID；三阶段覆盖的前提是发起节点也选择并固定该策略，不能只在目标节点安装。
- scopeOwner 默认当前认证主体；显式指定其他主体只在部署方有权为该主体运行节点时使用，不授予调用者冒充权限。
- run 作用域由可信 CapacityContext.runID 与域/owner 合成；父子 Run 默认不同。grant 作用域来自宿主 grants 白名单，能力绑定只能引用已批准的名字；namespace 不来自模型或提交输入。
- 包装能力的执行 Ref 固定 owner、作用域选择和配置。执行前核对请求的固定配置与安装绑定一致，不能靠改 config 切换数据域。
- 实际能力收到 ResolvedScope；principalID 来源于被 HostPolicy 验证的静态绑定，runID 来源于 Harness 上下文。模型输入内同名字段只是业务数据，不能替换 ResolvedScope。
- AgentNode 发起的包装动作把强制策略固定进 PreparedActionRequest.policies，按改写后的最终请求进行 admission 校验。所有执行这些 Ref 的节点均安装相同强制校验，并在 execution/reconciliation 叠加当前收紧策略。普通 Harness Driver 若未选择对应强制策略，不享有 admission 已检查 owner/config 的保证：动作可能先被接管，再在执行时拒绝；首版不改变 Harness 的目标侧准入规则。受信任宿主部署是安全边界，普通调用者不能注册任意执行节点，此保证不适用于恶意插件。
- 首版支持主体内的显式固定共享域，不支持任意跨主体共享授权、动态会话授权令牌或自动继承父记忆；这些需后续协议。定义多个 owner 的部署可用独立节点/绑定，不能省略校验。

这不修改 Harness CapacityContext，不假设其已有 principalID。恢复所用上下文必须来自原提交事实或核验后的固定引用。记忆更新可能有外部效果，必须独立处理；“忘记记忆”不等于擦除 Harness 的恢复历史。

## C07. 模型数据契约

下列为 /model 的公共类型；所有持久部分满足 Json 约束。按内容块顺序保留信息，不仅提取文本。

```ts
type Support = "supported" | "unsupported" | "unknown";
interface ModelFeatures {
  text: Support; tools: Support; image: Support;
  jsonSchema: Support; streaming: Support;
}
type ModelPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string } // 首版仅显式启用的 base64 小值
  | { type: "tool-call"; id: string; name: string; arguments: Json; argumentsText?: string }
  | { type: "tool-result"; callID: string; value: Json; isError: boolean }
  | { type: "provider"; adapter: Ref; bindingDigest: string; value: Json };
interface ModelMessage {
  role: "user" | "assistant" | "tool";
  content: ModelPart[];
}
interface ModelTool {
  name: string; description: string; inputSchema: JsonSchema;
}
interface ModelRequest {
  instructions: string;
  messages: ModelMessage[];
  tools: ModelTool[];
  output: { kind: "text" } | { kind: "json-schema"; schema: JsonSchema };
  providerState: { adapter: Ref; bindingDigest: string; value: Json } | null;
}
interface ModelUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens: number | null;
}
interface ModelResult {
  content: ModelPart[];
  finish: "stop" | "tool-calls" | "refusal" | "incomplete";
  usage: ModelUsage;
  providerState: ModelRequest["providerState"];
  responseID: string | null;
}
type ModelEvent =
  | { type: "text-delta"; index: number; text: string }
  | { type: "tool-delta"; index: number; callID: string | null; argumentsText: string }
  | { type: "completed"; result: ModelResult }
  | { type: "error"; issue: Issue };
interface AgentAnswer {
  text: string;
  content: ModelPart[];
  usage: {
    known: ModelUsage;
    modelActions: number;
    missingUsageActions: number;
  };
}
```

请求不携带凭证或自由 provider URL；绑定通过固定 Capacity config 选择。tool-call 只允许 assistant 消息，tool-result 只允许 tool 消息，image 只允许适配器明确支持的输入位置；adapter 必须验证结构和关联关系。provider 块/状态只允许原 adapter 和 bindingDigest 的往返；不视为可交换的普通文本或可信指令。

provider 块用于保留继续调用必须的专属内容，例如签名或不透明推理条目；不要求或展示模型隐藏推理。块和 providerState 的 bindingDigest 均由模型包装器从固定绑定写入并校验，是小写十六进制 SHA-256，不从模型文本或业务输入取得。即使 providerState=null，也逐块检查 adapter 与 bindingDigest；缺失或跨绑定不匹配在发送前拒绝，context 不得改写这些标记。摘要用于绑定检查，不是授权签名。不得为规避类型而塞整份带秘密 HTTP 响应。适配器按协议维护 provider 块与消息的相对顺序；状态过期或不兼容明确失败，不静默丢失。

unknown 能力按不可用处理，直到宿主基于验证显式声明。首版验收必须实现文本和本地工具，两种异构协议；其他能力类型预留但只有实际实现/验证后才能标 supported。完整工具调用必须具有唯一 ID 和已解析的 Json 参数；未闭合参数进入 incomplete 或协议异常，不能执行。Responses 可另存可选 `argumentsText` 作为未改写的原始参数字符串，仅用于协议回放：存在时必须解析为与 `arguments` 规范化相等的 Json，不得修剪空白；缺失时按已解析 Json 规范化回放，不向旧记录补写原文。工具校验和执行仍只使用 `arguments`。Anthropic 编码继续传递 Json 对象，不产生该字段。finish=tool-calls 必须有至少一个完整调用，finish=stop 不得含调用；refusal/incomplete 即使携带部分调用也不得派发。未知结束原因或结构冲突属于协议诊断，不能猜作 stop。

usage 单项未知填 null；零仅表示明确返回零。AgentAnswer.usage.known 对各项仅在全部相关成功模型结果均提供该项时求和，否则该项为 null；missingUsageActions 统计至少一项常规 input/output/total 未知的结果。失败或结果不明的调用费用可能缺失，不能把成功结果汇总当总账单。成本估算另行标记，不放入“实际费用”。

ModelEvent 只接节点本地进度，completed 事件仍不是 Harness 提交确认。中途进度丢失可接受，不支持调用端据此恢复或派发工具。最终 Report 才进入结果接纳流水线。原模型结果保存在 Action 记录；AgentAnswer.text 只是按顺序连接 text 块，不能替代结构化内容或审计记录。

## C08. 模型执行、核对与重试

**已确认选择：请求已发出而无法确定结果时，首版暂停核对，不自动产生第二次模型费用。**

1. 默认关闭供应商 SDK、HTTP 包装器和适配器的自动请求重试；一次 execute 只发起一次模型业务请求。传输连接内部机制不得重发非幂等请求。
2. execute 意图前未派发由 Harness 原规则恢复；一旦可能已发出，断连、超时、AbortError、查无结果都不证明未执行。
3. 已提交 ModelResult 直接复用。节点已有持久完整报告时按原 Attempt 重投报告，不重发推理。
4. reconcile 仅做可靠查询/核验；能够确认结果则 settled。无可靠查询能力、缺少可用 ID 或查询仍不确定则 unresolved。responseID 是线索，不是结论。
5. 即使模型没有调用业务工具，仍可能发生计费，不按 read 自动 retryable。现有 resolveAction.allow_retry 只接受已完成的 recheck-only → retryable 安全证明，不能仅凭管理员 evidence 解除 unresolved。模型结果仍未知时的显式风险授权使用 C08.1 的独立扩展；不得换 Action ID 或伪造安全重试证明。
6. 明确的认证/请求拒绝等确定失败按 C09 结算；其中“可稍后重试”建议不等于 SDK 自动重试授权。没有确定响应的传输异常保留未知效果。
7. 不默认启用供应商托管搜索、代码执行、远程 MCP 等额外效果；模型只产生本地工具请求，由编排另建受管理 Action。支持托管效果须另订恢复边界。
8. 凭证解析失败等可证明发生在请求之前的失败保留安全阶段信息；不将其扩大为所有网络错误均安全重试。

### C08.1 模型人工重试的最小 Harness 扩展（已实现）

这是本轮新增的 Harness 能力。原 [resolve.ts 的 safeRetryReport](../../harness/src/execution/resolve.ts) 要求最近一次完成的 recheck-only 报告为 retryable；模型的 unresolved 仍不能走安全重试。AG02 已同步修订 Harness 管理契约，AG03 实现下列独立分支，不改变原 allow_retry 的安全证明要求：

```ts
// 已加入 Harness ActionResolution；不是 AgentClient 自动调用的接口。
type ModelRetryResolution = {
  kind: "allow_model_retry";
  acceptDuplicateCharges: true;
};
```

沿用 ResolveActionRequest 的 requestKey、actionID、expectedRevision、evidence。该分支表示操作者接受原请求可能迟到完成、再次计费及输出不一致的风险，不声明原请求未执行；evidence 必须写明核对经过和批准原因。协调端部署配置增加 modelRetryTargets（固定模型执行 Ref 数组，默认空）；宿主从部署清单审阅后显式配置，只列入不执行供应商托管工具的模型 Capacity。它不是新角色或动态授权服务，也不接受客户端用 config、ID 前缀或 Issue.code 自证“这是模型”。

准入条件同时成立：原业务主体与管理员仍有对应权限；管理员有 admin.resolveAction 及目标/主体范围授权；固定 target 在协调端 modelRetryTargets 白名单；Action 曾派发、仍 blocked 且未终结，Action/Run 均未有效取消且 Run 未终结，没有在途/排队回合，执行预算有余；最新已完成 recheck-only 回合有与当前 Attempt 匹配、来源及结构有效的 unresolved 报告。模型包装器在无查询能力时也能返回真实的 unresolved。缺少核对记录返回 RECONCILIATION_REQUIRED，权限或白名单不符返回 FORBIDDEN，其余沿用现有 revision/状态/预算错误。

批准命令原子记录原核对报告、操作者与明确风险接受，排队一次原 Action 的重试授权；执行前再次复核权限、白名单、取消和预算，经现有 execute intent 一次性消费授权。每次批准最多允许一个新的 execute 派发，不重置 executionCount，不修改固定请求/绑定，不允许自动恢复从这次批准再生成第二次授权。同键重放返回原回执；新一次结果不明仍暂停，须重新核对并取得新的批准。旧 Attempt 迟到报告仍只走现有观察与资格规则，不与新结果拼接或派发其工具。

白名单丢失或旧绑定不可用不回落到新版本。旧协调端按严格请求校验拒绝未知分支，客户端原样报错，不降级为 allow_retry 或重新 submit。未部署该扩展的旧协调端只可使用原有查询、核对和确定结果补录。

## C09. 错误分层

```ts
declare class AgentExecutionError extends Error {
  readonly issue: Issue;
  constructor(issue: Issue);
}
declare class AgentClientError extends Error {
  readonly operation: "start" | "invoke" | "get" | "wait" | "cancel";
  readonly phase: "submit" | "query" | "wait" | "cancel";
  readonly requestKey: string | null;
  readonly runID: string | null;
  readonly harness: ErrorInfo | null;
  readonly cause: unknown;
}
```

AgentExecutionError 仅供能力表达**已经确定的业务失败**；不能用它表示未知副作用。工具 wrapper 将其转为 failed 报告。结构不可识别、非法输出或普通异常走 Harness 原有校验/核对，不伪造成功/失败。Agent 层业务 Issue.code 采用 AGENT_* / MODEL_* 命名，不向 Harness ErrorCode 枚举偷偷新增值。

| 来源 | 处理 |
| --- | --- |
| 本地定义/装配非法 | HarnessError(INVALID_ARGUMENT / DUPLICATE_DEFINITION / VERSION_UNAVAILABLE 等已有错误)，发生在任务提交之前 |
| 模型明确拒绝/未完成 | ModelResult 状态；默认策略转换为 MODEL_REFUSED / MODEL_INCOMPLETE |
| 已确定认证/限流/服务端拒绝响应 | failed Issue（MODEL_AUTH / MODEL_RATE_LIMIT / MODEL_PROVIDER_REJECTED）；保留脱敏协议状态，不能假设任意 5xx 已无效果 |
| 请求后传输异常/不确定异常 | 保留未知效果，reconcile 或阻塞 |
| 输出 schema 失败 | 复用 Harness OUTPUT_VALIDATION_FAILED 接纳规则；不自动再次执行 |
| RPC 错误/本地等待中止 | AgentClientError 包装原 ErrorInfo，不改底层 disposition，不伪装为 Run 失败 |

submit 已确认后，后续 get/wait 的 rejected 只描述查询，不撤销接管；错误必须保留 runID、requestKey 和 phase。脱敏不等于丢弃定位依据，但不保存 API Key、认证头、SDK 实例或任意完整请求转储。

## C10. 调用端协议

```ts
interface StartAgentRequest {
  requestKey: string;
  input: Json;
  limits?: Partial<RunLimits>;
}
interface WaitOptions {
  timeoutMs?: number;            // 默认 60000；有限非负安全整数，0 表示一次立即查询
  signal?: AbortSignal;
  poll?: { initialMs?: number; maxMs?: number }; // 默认 250 / 1000
}
type WaitResult =
  | { kind: "completed"; run: RunView; outcome: Outcome }
  | { kind: "blocked"; run: RunView; issues: Issue[]; actionIDs: string[] }
  | { kind: "timeout"; runID: string; lastObserved: RunView | null };
interface RunHandle {
  readonly id: string;
  readonly requestKey: string | null;
  get(options?: CallOptions): Promise<RunView>;
  wait(options?: WaitOptions): Promise<WaitResult>;
  cancel(request: { requestKey: string; reason?: string }, options?: CallOptions): Promise<RunView>;
}
interface AgentHandle {
  start(request: StartAgentRequest, options?: CallOptions): Promise<RunHandle>;
  invoke(request: StartAgentRequest,
    options?: { submit?: CallOptions; wait?: WaitOptions }): Promise<WaitResult>;
}
interface AgentClient {
  agent(ref: VersionSelector): AgentHandle;
  run(runID: string): RunHandle;
}
declare function createAgentClient(client: HarnessClient): AgentClient;
```

start 转为 `client.submit({ requestKey, agent, input, config: null, limits? })`。不额外读取默认版本后写入请求，不把可变服务端默认限制复制进请求；底层接管时固定。省略 limits 保持省略，存在则规范化原内容。invoke = start + wait；等待参数不参与提交身份。同键不同内容仍拒绝。

agent/ref 和 run/id 只构造句柄，不触发网络、不创建任务、不表示已授权。start 只有确定接管后返回句柄；pending/响应不明则抛出含原 requestKey 的 AgentClientError。调用方使用原 HarnessClient.getCommand/getRunByRequestKey 核对；不自动生成或更换键。

wait 行为：

1. 立即查询 Run。已观察终态优先，返回 completed，其 outcome 再区分 succeeded/failed/cancelled；不是仅成功才叫 completed。
2. 无终态时，返回 Run.blocked；若 Run 正等待 Action，分页 listActions 并仅检查当前 wait.actionKeys 所属未终结动作的 blocked。否则可能遗漏“Action 已阻塞、Run 仍等待”的情况。
3. 发现动作阻塞后再 getRun 确认等待身份仍相同；终态优先，等待已变化则重新观察。查询不是事务快照，返回值表示最近一次有效观察，不承诺返回瞬间仍处于该状态。
4. 未阻塞则按 initialMs × 1.5 指数退避到 maxMs；观察 revision/wait 变化后重置。间隔须为正安全整数且 initialMs ≤ maxMs。首版无需长轮询或新的 RPC。正期限的所有分页、查询和休眠受本次期限及 signal 约束。
5. timeoutMs=0 表示单次探测模式：允许一次 Run 查询（RPC 上限 5000 ms）并返回其已见终态/Run 阻塞，否则 timeout；不是零毫秒墙钟保证，也不继续枚举 Action。该次 RPC 自身超时或 uncertain 按查询错误处理，不重查。正期限内单次 RPC 使用剩余预算；因本次等待期限耗尽的查询中止返回 timeout。正期限的 getRun、listActions 及阻塞复核查询若得到 disposition 为 uncertain 的 HarnessError，沿同一 runID、单调时钟期限、剩余 RPC 预算和当前轮询间隔再查；不按错误文本匹配，不重新计时。分页失败丢弃本轮游标和已收集阻塞，保留最后一次成功读取，下一轮从 getRun 开始。其他网络错误抛 AgentClientError。submit、cancel 和风险批准不重试。
6. 外部 signal 中止抛带 CALL_ABORTED 依据的 AgentClientError；不取消 Run。底层 Session 关闭时，在途请求可能先返回 uncertain，AgentClient 无法据此识别关闭；收到后续明确的关闭错误即停止轮询。不重建 Session，也不为此新增 Harness 接口。
7. timeout 只说明客户端未及时观察到结果；携带 lastObserved 或 null。最后已取得的终态优先于随后发现的本地期限到达。等待失败不自动重投 submit 或 cancel。

首版 wait 的阻塞范围是当前 Run 及其直接等待动作，不递归扫描委派子树。子 Run 阻塞不会自动投影到父 agent Action.blocked，父 wait 可能返回 timeout；调用者用原 HarnessClient.listActions 找到 remoteRunID，再查询/等待该子 Run。委派示例必须展示这个定位过程，不将父 timeout 解释为子树无阻塞。自动递归诊断留待后续。

cancel 必须另传 requestKey，缺省 reason 规范化为 null；调用底层 requestCancel，保留“受理不等于副作用撤销”的原语义。RunHandle 的创建 requestKey 不可复用为取消命令键。

## C11. 委派、预算和可观察性

自定义策略只从固定 delegates 获取目标 Ref，构造 kind=agent Action；子输入中显式选择要传递的内容。config 首版固定 null，子任务行为仍由目标定义确定。任务树沿用同一协调域的现有寻址、根深度/动作预算、结果/超时竞争和取消传播；不得等待任意已有 Run 或跨独立域假装同一事务。

子任务默认独立 run scope。需要同 owner 的共享记忆时，父子定义分别绑定宿主批准的 grant；委派本身不产生权限。失败/取消作为事实交给策略，不合并成成功文本。

Agent 轮数上限与 Harness maxFrames/maxActions/maxDepth/maxExecutionsPerAction 同时成立，先触达的限制先约束执行。Agent 层不得调高宿主预算以避免限制。成本仅为观测/估算，首版不宣称供应商账单硬上限。

manifest 与绑定依据可从继续点和 Action.request 的既有授权查询定位；完整模型用量从各模型 Action 的结果/观察获取。Lab 汇总只使用公开查询，保留未知/迟到/未采用结果的区别。采用/回退仍调用已有 admin.adoptVersion，不原地更改定义或运行记录。

## C12. 清晰使用示例与未纳入范围

以下为简化 API 用法；完整入口见 [SDK 示例](../../examples/agent/README.md)。

```ts
// 执行节点：只有这里持有供应商凭证和 Agent 定义。
import { createAgentNode, defineAgent } from "@dreamweaver_ai/agent";

const node = createAgentNode(nodeSession, {
  node: { nodeID: "worker-1", concurrency: { runs: 4, actions: 4 } },
  providers: {
    openai: {
      revision: "1",
      protocol: "openai-responses",
      accountIdentity: "team-project",
      apiKey: () => process.env.OPENAI_API_KEY!,
      models: {
        [modelName]: {
          features: {
            text: "supported", tools: "supported",
            image: "unsupported", jsonSchema: "unsupported", streaming: "unsupported",
          },
        },
      },
    },
  },
});
node.registerAgent(defineAgent({
  ref: { id: "researcher", version: "1" },
  model: { provider: "openai", name: modelName },
  instructions: "解释问题；需要事实时调用提供的工具。",
  tools: [searchTool],
}));
await node.start();
```

```ts
// 独立调用方：clientSession 来自已有 connectHarness，无模型凭证。
import { createAgentClient } from "@dreamweaver_ai/agent";

const client = createAgentClient(clientSession.client);
const agent = client.agent({ id: "researcher", version: "1" });
const result = await agent.invoke(
  { input: "解释一下这个概念", requestKey: savedRequestKey },
  { wait: { timeoutMs: 60_000 } },
);
if (result.kind === "completed") {
  console.log(result.outcome); // succeeded / failed / cancelled
} else if (result.kind === "blocked") {
  console.log(result.issues);
} else {
  console.log("稍后继续查询", result.runID);
}
const reconnected = client.run(savedRunID);
```

本例中的会话、modelName、searchTool、savedRequestKey/savedRunID 由应用提供；可运行示例必须补全并演示持久保存任务身份，不用每次随机新建键掩盖重投问题。

本稿不包含生产记忆策略库、动态插件安装、任意多模态、对话自动续接、人工审批事件、客户端流式、复杂多 Agent 团队或自动优化算法。相关能力后续可沿既有接缝扩展，但不能把预留类型和示例当作已交付功能。
