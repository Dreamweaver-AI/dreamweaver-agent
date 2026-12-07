# Harness v1 开发接入契约

状态：v0.5 讨论稿，补充请求体门禁、pending 命令的不确定性和默认限制解析时点；仍待审阅，不是已发布 SDK 的说明，也不表示现有实验已经实现本文全部接口。

起草日期：2026-10-26。

依据：[SPEC.md](SPEC.md)。首版交付可靠运行底座和通用扩展契约，具体上下文、记忆和业务能力通过后续实验确定。

## 1．契约范围与阅读方式

本文确定公开函数、参数、字段、返回值、错误和调用语义。下方 TypeScript 声明是候选公共接口；接口名称发生变化也必须更新本文。

文档分工：SPEC 管需求与范围，本文是公开语义的规范来源，DESIGN 说明内部机制与提交方式，TASKS 维护依赖及验收。后两者引用本文条款，不另建同一公开规则的完整定义；验收断言仍需保留。

公开接入面按调用角色划分，不对应五个模块各自暴露一套 API：

| 接入面 | 使用者 | 主要内容 |
| --- | --- | --- |
| 宿主装配 | 宿主应用 | 连接、注册定义、注入依赖、启动和停止节点 |
| 任务调用 | 应用调用方 | 提交、查询、取消和读取记录 |
| Agent 运行 | Agent 开发者 | 继续点、动作请求、等待和完成决策 |
| Capacity 扩展 | 能力开发者 | 校验、执行、检查点、进度和效果核对 |
| 受控管理 | 获授权的管理方 | 解除暂停、核对动作、采用和回退版本 |

租约、所有权代次、Core token、数据库事务、内部可靠待办和执行节点 RPC 由运行时封装。普通 Agent 和 Capacity 不获得修改这些记录的入口。其内部实现由 DESIGN.md 说明。

本文不定义上下文或记忆专用 schema、算法和默认处理链，也不承诺持久化任意 JavaScript 调用栈。

## 2．公共类型

以下声明组成同一份公共类型集合。`Json` 只接受标准 JSON 数据：不接受 undefined、非有限数值、函数、循环引用或带运行行为的对象。

```ts
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Timestamp = number;
export type CoreState = "started" | "suspended" | "resumed" | "completed";
export type DefinitionKind = "agent" | "capacity";

export interface Ref { id: string; version: string }
export interface VersionSelector { id: string; version?: string }
export interface Issue { code: string; message: string; details: Json }
export interface Continuation { entry: string; state: Json }

export type Outcome =
  | { kind: "succeeded"; value: Json }
  | { kind: "failed"; error: Issue }
  | { kind: "cancelled"; reason: string | null };
export type CapacityResult = Extract<Outcome, { kind: "succeeded" | "failed" }>;
export interface MetricSample { name: string; value: number; unit: string | null }
export interface Report<T> {
  payload: T;
  evidence: Json;
  measurements: MetricSample[];
}
export interface CancellationInfo {
  source: "client" | "parent" | "completion" | "agent";
  reason: string | null;
  requestedAt: Timestamp;
}

export interface RunLimits {
  maxDepth: number;
  maxActions: number;
  maxFrames: number;
  maxExecutionsPerAction: number;
  defaultWaitTimeoutMs: number | null;
}
export interface CallOptions { signal?: AbortSignal; timeoutMs?: number }
export interface PageRequest { cursor?: string; limit?: number }
export interface Page<T> { items: T[]; nextCursor: string | null }

export type ErrorCode =
  | "INVALID_ARGUMENT" | "UNAUTHENTICATED" | "FORBIDDEN"
  | "PROTOCOL_MISMATCH" | "SESSION_MISMATCH" | "NOT_FOUND" | "REQUEST_CONFLICT"
  | "REVISION_CONFLICT" | "STATE_CONFLICT" | "VERSION_UNAVAILABLE" | "DUPLICATE_DEFINITION"
  | "LIMIT_EXCEEDED" | "RUN_TERMINAL" | "ACTION_TERMINAL"
  | "EXECUTION_FENCED" | "RECONCILIATION_REQUIRED" | "CHECKPOINT_BUSY"
  | "NODE_STATE_INVALID" | "INVALID_DECISION" | "OUTPUT_VALIDATION_FAILED"
  | "CALL_ABORTED" | "TRANSPORT_UNCERTAIN" | "INTERNAL_ERROR";
export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  disposition: "rejected" | "uncertain";
  details: Json;
  retryAfterMs: number | null;
}
export declare class HarnessError extends Error { readonly info: ErrorInfo }

export interface SessionBinding { domainID: string; principalID: string }
export interface DomainInfo extends SessionBinding {
  protocolVersion: "harness/1";
  defaultLimits: RunLimits;
  maxPayloadBytes: number;
  maxValueBytes: number;
  maxFrameBytes: number;
  maxResponseBytes: number;
  maxPageSize: number;
  idempotencyRetention: "until-domain-reset";
}

export interface ActionRequest {
  key: string;
  kind: DefinitionKind;
  target: VersionSelector;
  input: Json;
  config: Json;
}
export interface AppliedPolicy { ref: Ref; config: Json }
export interface PreparedActionRequest {
  key: string;
  kind: DefinitionKind;
  target: Ref;
  input: Json;
  config: Json;
  policies: AppliedPolicy[];
}
export interface Checkpoint { revision: number; value: Json }
export interface AttemptView {
  id: string;
  number: number;
  nodeID: string;
  recovering: boolean;
  mode: "automatic-recovery" | "recheck-only";
  executeDispatched: boolean;
  startedAt: Timestamp;
  finishedAt: Timestamp | null;
}
export interface ActionObservation {
  id: string;
  attemptID: string | null;
  source: "execute" | "reconcile" | "operator" | "remote";
  observedAt: Timestamp;
  result: Outcome | null;
  evidence: Json;
  validationError: Issue | null;
  measurements: MetricSample[];
  reported: Json;
  validated: boolean;
  acceptedAsOutcome: boolean;
}
export interface ActionView {
  id: string;
  runID: string;
  revision: number;
  original: ActionRequest;
  request: PreparedActionRequest;
  status: "accepted" | "running" | "settled";
  latestAttempt: AttemptView | null;
  executionCount: number;
  checkpoint: Checkpoint;
  outcome: Outcome | null;
  outcomeObservationID: string | null;
  cancelRequested: boolean;
  cancellation: CancellationInfo | null;
  blocked: Issue | null;
  recheckRequested: boolean;
  remoteRunID: string | null;
  latestObservation: ActionObservation | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  settledAt: Timestamp | null;
}
export interface WaitView {
  id: string;
  actionKeys: string[];
  deadlineAt: Timestamp | null;
  winner: "results" | "timeout" | null;
}
export interface RunView {
  id: string;
  rootID: string;
  parentActionID: string | null;
  revision: number;
  agent: Ref;
  input: Json;
  config: Json;
  lifecycle: CoreState | null;
  continuation: Continuation;
  wait: WaitView | null;
  outcome: Outcome | null;
  cancelRequested: boolean;
  cancellation: CancellationInfo | null;
  blocked: Issue | null;
  limits: RunLimits;
  rootActionCount: number;
  frameCount: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  completedAt: Timestamp | null;
}

export interface SubmitRequest {
  requestKey: string;
  agent: VersionSelector;
  input: Json;
  config: Json;
  limits?: Partial<RunLimits>;
}
export interface SubmitReceipt { runID: string; acceptedAt: Timestamp; agent: Ref }
export interface CancelRequest { requestKey: string; runID: string; reason: string | null }
export interface VersionQuery { kind: DefinitionKind; id: string }
export interface VersionPointer {
  kind: DefinitionKind;
  id: string;
  ref: Ref | null;
  revision: number;
  evidence: Json;
  updatedAt: Timestamp | null;
}
export type CommandOperation = "submit" | "cancel" | "resumeRun" | "recheckAction" | "resolveAction" | "adoptVersion";
export interface CommandView {
  requestKey: string;
  operation: CommandOperation;
  status: "pending" | "applied" | "rejected";
  result: Json | null;
  error: ErrorInfo | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
export type HistorySubject =
  | { kind: "run"; runID: string }
  | { kind: "action"; actionID: string }
  | { kind: "version"; definitionKind: DefinitionKind; id: string };
export interface HistoryRequest extends PageRequest { subject: HistorySubject }
export interface HistoryRecord {
  id: string;
  sequence: number;
  at: Timestamp;
  runID: string | null;
  actionID: string | null;
  attemptID: string | null;
  type: string;
  data: Json;
}
export interface HarnessClient {
  submit(request: SubmitRequest, options?: CallOptions): Promise<SubmitReceipt>;
  getRun(request: { runID: string }, options?: CallOptions): Promise<RunView>;
  getRunByRequestKey(request: { requestKey: string }, options?: CallOptions): Promise<RunView | null>;
  getAction(request: { actionID: string }, options?: CallOptions): Promise<ActionView>;
  listActions(request: PageRequest & { runID: string }, options?: CallOptions): Promise<Page<ActionView>>;
  requestCancel(request: CancelRequest, options?: CallOptions): Promise<RunView>;
  getCommand(request: { requestKey: string }, options?: CallOptions): Promise<CommandView | null>;
  getVersion(request: VersionQuery, options?: CallOptions): Promise<VersionPointer>;
  getHistory(request: HistoryRequest, options?: CallOptions): Promise<Page<HistoryRecord>>;
}

export interface Fact { id: string; actionID: string; actionKey: string; outcome: Outcome }
export type Wake =
  | { kind: "start" }
  | { kind: "results"; waitID: string; facts: Fact[] }
  | { kind: "timeout"; waitID: string; facts: Fact[]; pendingActionKeys: string[] };
export interface AgentRunView {
  id: string;
  rootID: string;
  parentActionID: string | null;
  agent: Ref;
  input: Json;
  config: Json;
  limits: RunLimits;
}
export interface AdvanceInput {
  frameID: string;
  run: AgentRunView;
  continuation: Continuation;
  wake: Wake;
}
export type Decision =
  | {
      kind: "dispatch";
      continuation: Continuation;
      actions: ActionRequest[];
      wait: { all: string[]; timeoutMs?: number | null };
    }
  | { kind: "complete"; outcome: Outcome; remainingActions: "cancel" };
export interface AgentDriver {
  ref: Ref;
  validateInput(input: Json): void;
  validateOutput(output: Json): void;
  advance(input: AdvanceInput): Decision | Promise<Decision>;
}

export interface CapacityContext<TDeps = unknown> {
  runID: string;
  actionID: string;
  attemptID: string;
  attemptNumber: number;
  signal: AbortSignal;
  config: Json;
  deps: TDeps;
  checkpoint: Checkpoint;
  saveCheckpoint(value: Json): Promise<Checkpoint>;
  reportProgress(value: Json): void;
  reportMetric(sample: MetricSample): void;
}
export type Reconciliation =
  | { kind: "settled"; result: CapacityResult }
  | { kind: "retryable" }
  | { kind: "unresolved"; reason: Issue };
export interface CapacityDefinition<TDeps = unknown> {
  ref: Ref;
  validateInput(input: Json): void;
  validateOutput(output: Json): void;
  execute(input: Json, context: CapacityContext<TDeps>): Promise<Report<CapacityResult>>;
  reconcile?(input: Json, context: CapacityContext<TDeps>): Promise<Report<Reconciliation>>;
}
export interface BindingContext {
  runID: string;
  actionID: string;
  attemptID: string;
  phase: "execute" | "reconcile";
  capacity: Ref;
  config: Json;
  signal: AbortSignal;
}
export interface DependencyBinding<TDeps> {
  create(context: BindingContext): TDeps | Promise<TDeps>;
  dispose?(deps: TDeps): void | Promise<void>;
}
export interface PolicyContext {
  domainID: string;
  principalID: string;
  runID: string;
  rootID: string;
  config: Json;
  phase: "admission" | "execution" | "reconciliation";
}
export interface HostPolicy {
  ref: Ref;
  rewrite?(request: ActionRequest, context: PolicyContext): ActionRequest;
  authorize?(request: PreparedActionRequest, context: PolicyContext): boolean | Promise<boolean>;
}
export interface ProgressEvent {
  runID: string;
  actionID: string;
  attemptID: string;
  at: Timestamp;
  value: Json;
}
export interface MetricEvent extends Omit<ProgressEvent, "value"> { sample: MetricSample }
export interface NodeOptions {
  nodeID: string;
  concurrency: { runs: number; actions: number };
  policies?: AppliedPolicy[];
  reportSpool?: { directory: string; maxBytes: number };
  onProgress?: (event: ProgressEvent) => void;
  onMetric?: (event: MetricEvent) => void;
  onError?: (error: ErrorInfo) => void;
}
export interface NodeStopResult {
  stopped: boolean;
  remainingRunIDs: string[];
  remainingActionIDs: string[];
}
export interface HarnessNode {
  registerAgent(driver: AgentDriver): void;
  registerCapacity<TDeps>(definition: CapacityDefinition<TDeps>, binding: DependencyBinding<TDeps>): void;
  registerPolicy(policy: HostPolicy): void;
  start(): Promise<void>;
  stop(options: { mode: "drain" | "interrupt"; timeoutMs: number }): Promise<NodeStopResult>;
}

export interface ResumeRunRequest {
  requestKey: string;
  runID: string;
  expectedRevision: number;
  evidence: Json;
}
export interface RecheckActionRequest {
  requestKey: string;
  actionID: string;
  expectedRevision: number;
  reason: string;
}
export type ActionResolution =
  | { kind: "settle"; result: CapacityResult; measurements: MetricSample[] }
  | { kind: "allow_retry" }
  | { kind: "allow_model_retry"; acceptDuplicateCharges: true }
  | { kind: "legacy_report"; reportID: string; attemptID: string; phase: "execute" | "reconcile"; reportDigest: string;
      maxValueBytes: number; basis: "recorded_configuration" | "administrator_approval"; source: string; scope: string };
export interface ResolveActionRequest {
  requestKey: string;
  actionID: string;
  expectedRevision: number;
  resolution: ActionResolution;
  evidence: Json;
}
export interface AdoptVersionRequest {
  requestKey: string;
  kind: DefinitionKind;
  ref: Ref;
  expectedRevision: number;
  evidence: Json;
}
export interface HarnessAdmin {
  resumeRun(request: ResumeRunRequest, options?: CallOptions): Promise<RunView>;
  recheckAction(request: RecheckActionRequest, options?: CallOptions): Promise<ActionView>;
  resolveAction(request: ResolveActionRequest, options?: CallOptions): Promise<ActionView>;
  adoptVersion(request: AdoptVersionRequest, options?: CallOptions): Promise<VersionPointer>;
}
export interface ConnectOptions {
  endpoint: string;
  tokenProvider: () => string | Promise<string>;
}
export interface HarnessSession {
  readonly binding: SessionBinding;
  getInfo(options?: CallOptions): Promise<DomainInfo>;
  client: HarnessClient;
  admin: HarnessAdmin;
  createNode(options: NodeOptions): HarnessNode;
  close(options?: { timeoutMs?: number }): Promise<NodeStopResult>;
}
export declare function connectHarness(options: ConnectOptions): Promise<HarnessSession>;
```

### 2.1 字段通则

- `Timestamp` 是 Unix 毫秒时间。权威运行记录由协调端赋时；非持久 ProgressEvent/MetricEvent 的 at 可以来自节点时钟，仅供观察。涉及执行资格和等待期限的判断以协调端为准。
- ID、请求键和版本是大小写敏感的非空字符串，不允许首尾空白。生成规则不属于公开契约，调用方不得解析不透明 ID。
- `Ref` 固定版本；`VersionSelector.version` 省略时选择当前默认版本。未建立默认版本时返回 `VERSION_UNAVAILABLE`。
- `config` 是影响本次行为、需要固定和记录的配置。凭证和活动连接通过依赖注入提供，不放入 `config`。
- SDK 在边界复制并按只读数据处理输入。校验器、Driver 和能力不得通过修改共享参数改变权威记录。
- 大型内容可以使用能力自己定义的 JSON 引用。引用的可恢复性及所指内容版本由能力保证，冻结引用字符串不等于冻结外部资源。
- 计数和并发度为正安全整数；超时时长为非负有限整数。分页大小在 `1..maxPageSize` 内，省略时取服务端公布上限与 100 的较小值。
- `RunLimits` 省略的项在首次接管时取 `DomainInfo.defaultLimits` 并持久固定；部署可拒绝超出其上限的请求，错误应给出对应字段与允许范围。
- `defaultWaitTimeoutMs = null` 表示默认无等待期限；Driver 可以为本次等待指定有限期限或明确指定 null。

### 2.2 JSON、规范化与数据边界

请求必须先解析和校验为受限制的 Json，再做结构化相等比较。对象键按解码后的字符串比较，键顺序无意义；数组顺序有意义；不做 Unicode 归一化。重复对象键必须在解析原文时拒绝，不能依赖普通 JSON.parse 丢弃前值之后再比较。

number 采用有限 IEEE 754 binary64 值；整数必须在正负 Number.MAX_SAFE_INTEGER 内，数值溢出和非零下溢必须拒绝。小数按 binary64 转换后的值比较，-0 规范化为 0；需要精确十进制或更大整数的业务数据使用由能力 schema 定义的字符串。各语言 SDK 必须遵守相同数值模型，不能各自使用不同精度推导请求指纹。

当前 JavaScript SDK 的 `Json` 继续使用原生值和原生 `string`，其单个字符串受所用运行时的可表示范围约束；Node 的 `buffer.constants.MAX_STRING_LENGTH` 以 UTF-16 代码单元计量，不是 UTF-8 字节上限，也不是可用内存的保证。各项 `*Bytes` 限制仍按下表的字节定义计算，不能直接拿字节数与该字符串长度比较。完整对象的物化还受部署资源约束。无法在当前宿主表示的单个字符串不能声称通过当前 `Json` API 透明返回；未来如需超出此范围，应另行定义并协商版本化引用或流式值接口，而不能静默改变现有值语义。此说明不是宣称现有实现已经完成端到端流式持久化或覆盖所有已公布的字节配置。

| 边界 | 适用范围与处理 |
| --- | --- |
| maxPayloadBytes | 单次公开 RPC 请求体的 UTF-8 字节数；超出时拒绝该请求，不接管变更 |
| maxValueBytes | 每个 input、config、continuation.state、Checkpoint.value、业务结果值，以及每份完整 Report 的规范化 JSON 字节数 |
| maxFrameBytes | 完整 AdvanceInput 的规范化 JSON 字节数，包括本次事实集合 |
| maxResponseBytes | 单次公开 RPC 传输响应体的字节数；未协商分块时即完整 JSON 响应的 UTF-8 字节数，协商分块后约束每个响应片；分页同时受条数和字节数约束 |

服务端必须公布这些限制，并保证合法的单条 View/HistoryRecord 可以作为完整逻辑响应返回；协商分块时可跨多个传输响应片，不能静默截断维护成功外观。未协商分块的旧客户端按原单响应格式处理，单项超过其响应能力时明确报错。接管前能够确定的超限应在写入前拒绝，不能部分保存。运行中才发现的超大结果保留有限诊断并暂停核对，不触发重新 execute；不能承诺完整保存超限原文。合法 Report 不因完整观察需要分块而被当作超限报告。

组装 frame 超限时，保留已提交事实并暂停 Run，原因标为 LIMIT_EXCEEDED，不能删掉部分事实后继续。首版不自动改变事实注入方式；能力可使用有版本和可恢复依据的内容引用控制载荷大小。降低部署限制不得使已经接管的合法记录无法查询；相应兼容处理由部署保留。

saveCheckpoint 的数据还受 maxValueBytes 约束；同一 Context 单个在途保存的要求同时限制并发写。首版不承诺无限写入吞吐量，流控在未接管写入时明确拒绝或等待，不能伪报保存成功。

## 3．连接、装配与节点生命周期

`connectHarness` 完成连接、认证与 `harness/1` 版本检查后返回 Session。`getInfo` 返回服务端确认的协调域、认证主体、默认限制和接入上限。调用方不能通过请求字段冒充其他主体。

Session 绑定首次确认的 domainID/principalID。后续每个 RPC 都携带这个绑定，服务端在执行操作前比较当前协调域和凭证验证得到的主体，不匹配则以 SESSION_MISMATCH/rejected 拒绝，不能先提交再让 SDK 检查返回身份。tokenProvider 可以更新同一主体的凭证；切换主体或域必须显式建立新 Session，SDK 不自动迁移请求键重试。

`createNode` 创建本地执行节点句柄。Agent、Capacity 和依赖工厂的函数留在部署节点，不通过注册请求传输可执行代码；SDK 向协调域登记的是可处理定义与节点身份。

注册只允许在 `start` 前进行。同一个节点重复注册相同类型和 Ref 返回 `DUPLICATE_DEFINITION`。同一协调域中的相同 Ref 必须具有一致的输入输出约束和行为语义，部署方负责版本内容一致性。

首版不普遍检测相同 Ref 的实现语义是否一致。运行前输入复核只能发现实际发生的约束冲突，不能据此证明代码、依赖或行为相同；本稿不增加定义摘要接口。

registerPolicy 登记策略定义，NodeOptions.policies 选择用于本节点新动作准备及当前权限收紧的 Ref/config。配置通过 PolicyContext.config 传给实现，不能使用新配置替代已接管动作保存的配置。可以同时登记旧版和新版定义，只将所选版本用于新动作。

`start` 成功表示节点已登记且可以领取工作，不代表节点上的任何任务已经完成。重复 start、停止后重新 start 或启动后注册返回 `NODE_STATE_INVALID`。同一域内同时使用相同 nodeID 的节点必须拒绝冲突注册，不能继承对方执行资格。

`stop` 首先停止领取新工作：

| 模式 | 行为 |
| --- | --- |
| drain | 在期限内等待本节点在途调用完成，继续维护执行资格；期限结束仍有调用时返回 stopped=false |
| interrupt | 立即对本节点在途调用发出取消信号，在期限内等待其退出；不合作的调用仍可能存在，返回剩余工作 |

等待中的 Run 不占本地编排调用，不要求 drain 等待其整个业务任务完成。`stopped=true` 表示本节点管理的在途调用已退出，不能推导出外部提供方已经停止处理请求。停止节点不等于取消 Run；剩余任务保持可查询，并按执行资格和恢复规则处理。

stop 可以重复调用。drain 超时返回 false 后仍不领取新任务，并维护尚在执行的调用资格；可以再次 drain 或收紧为 interrupt。interrupt 后不能退回 drain，立即中止本地上下文的新操作、停止续期并在可连接时请求释放执行资格。已经停止的节点重复 stop 返回当前停止报告。

`close` 对所有本 Session 节点发出 interrupt，最多等待指定 timeoutMs；省略时为 5000 毫秒。随后释放连接并返回合并的剩余工作报告，不对业务 Run 发出取消命令。返回 stopped=false 时，任意不合作代码仍可能运行。重复 close 返回第一次关闭报告，已关闭 Session 不接受新调用。

连接不可用时停止新的认领、派发和检查点写入，不能承诺远端资格已经即时撤销。已经派发的 execute 可以在最后一次成功确认的租约保守有效期内继续，暂时断连不要求立即发出 abort；本地期限必须用单调时钟，按该次已确认授予/续期请求的发送时刻、租约时长及安全余量计算。未获确认的续期请求不能延长期限，到期或已知失去资格时中止 Context。已发送的请求仍可能继续产生效果。

重连只有在本地 Context 尚未到保守期限、未被中止，且协调端确认相同节点 incarnation/代次的资格仍有效、未取消或被接管、权限仍适用时，才恢复受管理操作。协调服务重启不无条件延长旧租约，过期资格或已中止的 Context 不得复活。失去资格后的迟到结果只作为观察处理；进程隔离和强制终止属于部署责任。

当前实现可选 `reportSpool`：目录绑定 domainID、worker 主体和 nodeID，保存完整报告后才发送，持久确认后删除；重启回放保留原 Attempt，仅作为迟到观察。`maxBytes` 为逻辑预算，容量不足时在调用 Capacity 前等待；不代表物理磁盘预留。首次完整保存前退出或 I/O 故障仍可能丢失未确认报告，不能据此推断外部未执行。目录排他使用，不能带入新域。实现及证据见 [T20 spool](reports/t20-node-report-spool-2026-10-29.md)和 [T22](reports/t22-2026-11-05.md)。本段同步已有实现，不改变讨论稿待审阅状态。

## 4．请求身份、接管与命令回执

### 4.1 幂等范围

所有持久变更操作必须携带调用方生成并保存的 `requestKey`：submit、requestCancel、resumeRun、recheckAction、resolveAction、adoptVersion。

身份范围为 `(domainID, principalID, requestKey)`，绑定操作名、目标和原始请求内容。不同操作也不能复用同一请求键。

相同身份和相同规范化请求返回原操作结果；不同内容返回 `REQUEST_CONFLICT`。JSON 对象键顺序不影响请求相等，数组顺序有意义；SDK 将可选字段的 undefined 规范化为省略，显式 null 与省略的区别按对应字段定义处理。

每次请求先通过当前协议、请求体大小及认证门禁，再检查访问权限、查询已有回执；已应用请求重放时直接返回历史结果，不因当前 revision、默认版本、默认运行限制或节点可用性变化重新执行。`maxPayloadBytes` 仍约束重放请求；原请求体超过新上限时，可用较小的 `getCommand` / `getRunByRequestKey` 请求找回原结果，不为历史请求放宽读取上限。首次业务提交才做适用的 revision 条件检查；根 submit 在准备阶段解析候选默认版本，在最终接管时按当前部署默认 RunLimits 合并原请求的显式限制，并重新检查部署允许范围。pending 不冻结缺省预算，协调端重启可能改变尚未接管请求的缺省值；Run 接管后完整 limits 固定，重放不重新计算。

`SubmitReceipt` 表示 Run 与请求映射已持久接管，不表示已执行。其他变更操作成功时，同样必须已有确定的提交结果。返回的 View 是该次操作提交时的观察快照，不是持续更新的对象。

根 submit 在接管前解析候选 Agent Ref，并将固定 input 交给持有该版本的节点运行纯 validateInput。校验作业绑定原命令、主体、完整请求及候选版本；依赖默认指针时在最终提交检查其 revision，变化则重新准备。校验通过后才原子创建 Run 并返回 SubmitReceipt；无效输入以 INVALID_ARGUMENT 拒绝，已知版本暂时没有校验节点则按 4.4 节有界等待，超期才以 VERSION_UNAVAILABLE 拒绝，均不得提前创建 Run。根 submit 不套用 Action rewrite。

事务外校验期间命令可以是 pending，原请求必须持久保存。确定拒绝与命令收据共同提交，并隔离尚未返回的校验作业，之后不得后台转为接管；同键重提回放拒绝，依赖修复后另发新命令。若尚不能确定原命令是否提交，只能继续 pending 或向客户端报告 uncertain，不能先报 rejected 再继续提交。

同一次调用已确认命令登记后，若等待期间认证失效、访问被撤回或协调权转移，且无法再取得权威终结回执，只能结束该调用并报告 uncertain；不得向失效凭证透露回执，也不得把读取失败当作命令拒绝。调用方恢复有效接入后使用原键核对。请求首次门禁失败以及已读取的持久 rejected 回执仍为确定拒绝。

### 4.2 丢失响应

`getCommand` 可以返回 pending、applied、rejected 或 null：

- applied：result 是对应变更方法原返回值的 JSON 快照。
- rejected：error 是确定拒绝结果，不能含 disposition=uncertain。
- pending：请求身份已被持久识别，最终结果尚未确认。
- null：在本次查询时没有找到已登记命令。

pending 的 result/error 都为 null；applied 的 error 为 null，result 为原方法结果；rejected 的 result 为 null。访问命令回执仍须检查当前认证与授权，不因请求键相同放宽访问权限。

pending 和 null 都不能证明原请求以后不会提交。调用方继续使用原 requestKey 查询或重提，不另建逻辑请求。`getRunByRequestKey` 仅查询当前主体的 submit 请求；未接管或未找到时返回 null，键已用于其他操作时返回 `REQUEST_CONFLICT`。

首版幂等回执、动作身份和恢复必需记录保留至协调域显式重置。重置后必须使用新的 domainID；旧幂等身份不能在相同域中静默重新生效。自动清理和有限保留期协议留待后续版本。

### 4.3 限制

maxDepth 以根 Run 深度为 0，限制后代深度；maxActions 统计整个根任务树新建的逻辑 Action，重投不重复扣减。后代继承根限制，不能自行放宽。

maxFrames 限制每个 Run 新建的持久 frame 总数，包括 start frame；frameCount 初值为 0，建立新 frame 时原子检查并加一。同一 frame 重求值、重投或恢复不重复扣减，子 Run 从自己的 0 开始并继承同一上限。空 actions、立即超时及重读已完成动作产生的新 frame 同样计数。预算耗尽时不能创建下一 frame，不消费其唤醒事实、不改变继续点；查询、控制取消和效果核对不受此预算阻止。它不承诺强制终止一个永不返回的插件调用。

maxExecutionsPerAction 只限制 execute 的派发，不限制只读核对。每次派发前，运行时先持久记录执行意图并增加 executionCount，Attempt.executeDispatched 记为 true；边界崩溃可能消耗名额而实际上未进入 execute，不能用这个计数证明外部效果已发生。

Attempt 表示一次受资格约束的处理回合。mode 持久固定为 automatic-recovery 或 recheck-only；recovering 表示本回合是否处理恢复，不替代 mode。恢复回合可以先 reconcile，再至多派发一次 execute，二者使用同一 attemptID；只核对的回合 executeDispatched=false。核对和补录确定结果在执行名额耗尽后仍允许，retryable 也不能绕过 execute 次数限制。

达到限制后保留原因并停止新的执行。允许查询、取消、核对和根据证据补录确定结果，不允许通过重放旧命令重置计数。能力内部自行执行的业务循环不自动获得独立 Action 保证，能力作者需要按约定暴露管理边界。

| 超限位置 | 必须确定的结果 |
| --- | --- |
| submit 请求的限制不合法或超过部署允许值 | 整个请求拒绝，不创建 Run |
| dispatch 超出 maxActions/maxDepth | 整个决策不提交，不创建部分动作、不消费 frame 事实、不扣部分预算；Run 暂停，blocked.code=LIMIT_EXCEEDED |
| 建立下一 frame 将超过 maxFrames | 不创建新 frame，不消费待处理事实；保留已提交 wait/唤醒条件并暂停，blocked.code=LIMIT_EXCEEDED；已有最后一个 frame 仍可提交合法完成 |
| execute 将超过 maxExecutionsPerAction | 不记录新的 execute 派发；Action 保留现有结果或未知状态并暂停，blocked.code=LIMIT_EXCEEDED |
| 数据或 frame 超限 | 按 2.2 节处理，保留此前已经提交的记录 |

解除暂停不会增加已固定的预算。若阻塞原因永久成立，resumeRun/allow_retry 不能使它消失；仍可核对、补录确定结果或取消任务。首版不提供在途修改限制的接口。

### 4.4 纯校验与准备的期限

根 submit、Action/完成决策的远端准备及 operator settle 使用有界准备轮次。总期限在轮次首次持久建立时由协调端计算，时长由部署配置为有限正值；请求重放、节点改派、默认指针变化或协调端重启均不重新计时。根/人工命令的请求结构、权限、未知 Ref/缺省指针等确定错误可立即拒绝；已知版本暂缺可用节点则在预算内等待，避免滚动重启空档立即终结命令。frame 决策准备失败仍按 6.3/8 节阻塞；operator 合法成功报告的业务输出约束失败仍按 7.5 节接纳并合成失败，不改成请求拒绝。

纯校验没有业务副作用，可在节点会话失效或分配超期后重新安排。每轮及每次分配分别关联身份，首次接纳结论须检查当前轮次、有效分配、节点身份及完整载荷；改派或开始新轮次后，旧结论不得复活。已在有效分配中持久接纳的结论，可在同一有效轮次及候选下复用，不因来源节点后来离线而自动失效，最终提交仍复查当前权限。无需等待失联节点的纯校验代码物理退出，才能隔离旧分配。

| 所属路径 | 等待及到期裁定 |
| --- | --- |
| 根 submit / operator settle | 预算内命令保持 pending；到期时与成功提交条件竞争。只有权威事务确定命令尚未 applied，才能提交 VERSION_UNAVAILABLE/rejected 并隔离该轮工作。拒绝不创建 Run、不修改 Action；原报告/请求仍留命令记录 |
| frame 的 dispatch / complete 准备 | Driver 返回后的候选 Decision 持久绑定原 frame，等待远端准备不占本地 Driver 槽。到期且未提交时保留候选、frame 和事实，Run.blocked.code=VERSION_UNAVAILABLE；不消费事实或部分接管动作 |
| 已有 execute/reconcile 效果报告的验证 | 保留报告及待验证原因，不套用未接管命令的拒绝规则，不把超期当成已完成或可重新 execute 的证据 |

期限到达不代替持久提交证据；数据库不可用或原提交仍 unknown 时只能保持未确认/uncertain，不能猜测 rejected。到期处理还要检查原命令/frame 和 Run 终态，不能覆盖已提交取消或其他结果。准备超期的错误或阻塞 details 包含阶段及原期限，ErrorInfo.retryAfterMs 或 Issue.details.retryAfterMs 给出部署配置的退避建议。客户端 CallOptions.timeoutMs 仍只控制本次等待，不改变上述期限。

根/人工命令一旦 rejected，原 requestKey 始终回放该拒绝；retryAfterMs 不表示原命令届时会重新执行，恢复条件后另发新命令。frame 准备超期首版由获授权方显式 resumeRun 重试，节点上线本身不自动推进；恢复隔离旧轮次，建立新的准备期限，复用原 frame 和待提交 Decision，并重新准备及检查当前权限、指针、预算和执行资格。此过程不新建 frame、不增加 frameCount，也不继承旧推进者资格。

## 5．状态查询、结果与观察

Run 的 `lifecycle=null` 表示尚未开始，不新增 Core 状态。`completed` 必须有 outcome；未完成时 outcome=null。`blocked` 与 wait 表达推进条件，不是新增 Core 生命周期状态。

### 5.1 生命周期与调度状态

公开 lifecycle 表示 Core 最后一次已确认迁移，不单独代表实时调度资格；推进还需检查 outcome、cancelRequested、blocked、wait 和内部执行资格。

| 事件或情况 | Core 记录及推进条件 |
| --- | --- |
| Run 已接管，尚未开始 | lifecycle=null、outcome=null |
| 首次开始 | 合法 start、首个 frame 输入与 frameCount 共同提交后，才调用 Driver |
| dispatch 提交并等待 | 通过合法迁移进入 suspended，动作可继续执行 |
| 等待满足，准备下一 frame | suspended → resumed 与新 frame、frameCount 共同提交，之后才能执行该 frame |
| resumed 后再次 dispatch | resumed → suspended，可反复等待和恢复 |
| Driver 或准备阶段阻塞 | 保留最后已确认 lifecycle，blocked 非空；不得据此继续业务推进，安全交接后可记录 suspended |
| 业务成功或失败 | 活动态合法完成为 completed；若原先 suspended，先合法 resume，不跳过 Core 规则 |
| 取消 | 由运行时控制路径核对未决交接、隔离旧推进者，使用 Core 允许的路径完成 cancelled，不调用 Driver |

blocked 可以与 null、started、resumed 或 suspended 并存；它不伪装成已经完成的 Core 迁移。cancelRequested 生效后，即使 lifecycle 暂未 completed，也不能接管新业务决策。取消收尾不依赖 Agent 版本在线、业务预算或能力核对完成。

Action 的 accepted/running/settled 是动作记录状态；不能与 Run 的 Core 四态混用。暂停核对时 Action 可以保持 running 且 blocked 非空，checkpoint 和历史仍可查询。

取消终态后的外部效果仍未知时，Action 保留 blocked 原因和必要的恢复记录，直到核对取得确定观察；这不改变 Run 已完成的取消结果。首版 Engine 不因取消或租约过期自动安排新的核对，普通恢复扫描不自动调用该 Action 的 reconcile；由获授权宿主或管理方显式调用 recheckAction/resolveAction。宿主可以自动化调用管理入口，不要求人工点击；已经接管的只核对回合仍可按原模式恢复，迟到观察仍保留。

`outcome` 是权威管理结果，`latestObservation` 是实际取得的观察。Action 因取消而终结后，仍可能观察到外部成功或失败；该观察通过 acceptedAsOutcome=false 及历史记录保存，不覆盖既有终态。

### 5.2 结构化结果观察

ActionObservation.result 是通过 JSON 和对应来源结构检查的报告结果；成功值仍可能未通过业务输出约束，此时 validated=false、validationError 非空。非法结构或没有完成结果的 retryable/unresolved 核对，result=null。validated 表示适用校验已通过，不是底座对外部世界状态的独立证明。

evidence 保存报告依据，reported 保存可持久化的原报告或诊断。source=remote 时，结果由唯一子 Run 的权威记录提供，允许完整 Outcome，包括 cancelled；execute/reconcile/operator 的结果仍限于 CapacityResult。

acceptedAsOutcome=true 仅表示 observation.result 原样成为该 Action 的管理结果。输出校验失败时，原成功报告保留为 result，acceptedAsOutcome=false，管理结果合成为 OUTPUT_VALIDATION_FAILED；ActionView.outcomeObservationID 和 action.settled 历史关联其来源。取消产生的管理结果没有外部结果来源时，该字段为 null。

合法观察、可采用的管理结果及对应历史应按 7.5 节一致提交。已有取消或其他终态时只追加观察；取消后的效果得到确定核对且无未解决冲突时清除相应 blocked，不改变终态。没有确定结果的报告不能清除效果未知的原因。

同一可信来源的冲突报告不得按最后写入覆盖：保留冲突诊断，是否需要暂停由当前权威处理回合或受控管理端决定；过期报告者不能直接改 blocked 或其他权威状态。已经存在的终态保持不变，额外核对原因仍可查询。latestObservation 按权威观察记录顺序更新，完整依据通过 getHistory 读取。

settledAt/completedAt 是管理终态首次提交时间，之后不因迟到观察而改变。createdAt 到终态时间是端到端时长，Attempt 的 startedAt/finishedAt 是该处理回合时长；updatedAt 不能被当成完成时间。尚未结束或未能取得结束时刻时保持 null，不把缺失时长当作零。

listActions 仅列指定 Run 自身的动作，不自动展开后代。首次查询固定动作创建序列高水位，按不可变创建序列进行键集分页；后续页不混入新建动作，不重复或跳过该集合内的动作。每条 ActionView 的可变字段取读取该页时的已提交值，首版不承诺跨页冻结全部字段；需要刷新状态时发起新查询。

getHistory 按 subject 返回不可变历史，以首查序列高水位固定读取集合，sequence 在该查询流内单调递增；后续页不混入新历史。两类 cursor 均绑定协调域、主体、方法、查询条件、高水位及位置，分页重新检查当前权限。游标可由服务端认证的无状态内容实现，不要求写入查询快照；不可伪造但不必隐藏业务秘密，不能存凭证。无效、跨主体/域或不匹配条件返回 INVALID_ARGUMENT。首版无自动过期，正常协调端重启后仍可使用；新记录通过新查询取得。

Run 历史中引用 Action 的决策和等待记录，除检查 Run 权限外，还要逐项检查被引用 Action 的当前固定目标 Ref 权限；决策直接披露的原目标也须授权。策略改写或默认版本解析后，以持久 Action 的实际固定 Ref 复核，不能用原选择器代替。某页任一返回项所需权限已撤销时拒绝整页；分块响应的每个续片也对冻结页重新执行同样检查，不能通过后续分片取得已撤权内容。

至少保留 run.accepted、run.frame_created、run.decision_committed、run.cancel_requested、run.completed、run.blocked、action.accepted、attempt.started、checkpoint.committed、action.observed、action.settled、action.blocked、wait.created、wait.resolved、resolution.applied、version.adopted 这些适用记录及关联身份。run.frame_created 关联 frameID 与 frameCount，attempt.started.data.mode 与 AttemptView 一致。action.observed 的 data.observation 是完整 ActionObservation，action.settled 的 data 明确包含 outcome、sourceObservationID 和 settledAt；Run 的完成记录同样关联 completedAt。历史 type 允许增加新值，调用方必须容忍未知事件类型。

### 5.3 持久指标与实时观察

Report.measurements 是与业务输出分开的持久指标；没有样本时返回空数组。execute、每种 reconcile 结果及人工 settle 都有明确的指标位置，远端结果的报告也使用相同元数据规则。指标随 ActionObservation 和 action.observed 历史保存，可通过 getAction.latestObservation 或 getHistory 查询，不加入 Fact.outcome 或业务成功值，因此不会改变 validateOutput 的业务 schema。

每个样本的 name 为非空字符串，value 遵守本协议有限数值规则，unit 为非空字符串或 null。名称和单位的具体业务语义由能力版本定义；底座不默认跨样本、跨 Attempt 或跨核对报告求和。报告的幂等来源身份决定 observationID，同份报告重投不能新增指标记录；不同核对回合仍是不同观察，不能把它们简单累计成消耗。

onProgress/onMetric 以及 reportProgress/reportMetric 仍为非持久观察，可以重复、丢失或乱序；回调失败不改变任务结果，也不自动升级为 measurements。未报告不能解释为零；进程在返回报告前崩溃时，实际消耗可能未知，不承诺完整计费。持久指标不要求首版实现评估算法或实验平台。

## 6．Agent Driver 与继续点

### 6.1 推进输入

首次推进使用 `continuation={entry:"start",state:null}` 和 start 唤醒。之后使用上次成功提交的继续点。

根输入在 submit 接管前校验，子 Run 输入在父 dispatch 接管时完成同等校验。执行节点可在 Core start 前复核固定版本的输入约束；缺少代码或发现实际输入约束冲突时阻塞 Run，不调用 advance，不自动发明业务失败或换版本。此复核不保证检测任意同 Ref 代码差异，也不改变已经提交的接管回执。

AdvanceInput 是绑定 frameID 的持久输入快照。同一 frame 可以因故障或竞争被多次求值，run、continuation 和 wake 的内容保持一致。Driver 接收精简的只读视图，不接收执行租约或可直接写运行记录的句柄。

Driver 必须允许重复求值；对同一输入产生稳定决策。模型调用、文件与网络读写、时间或随机值等影响业务决策的外部信息，通过受管理 Action 或已固定输入取得。Promise 返回形式不构成任意 I/O 可以直接放入 advance 的许可。

Driver 成功返回只代表产生了决策。只有运行时原子提交成功，才确认本 frame 的事实处理，并保存新继续点、Action、等待及可靠待办；同库 Agent Action 的唯一子 Run 在该次提交共同创建。求值失败和提交未知均不能提前消费事实。

推进期间新到的事实必须保留，不能被提交时顺便消费；Run 继续时由适用的后续 frame 读取，已经终结时保留为历史。管理层解除暂停后重试同一 frame，也不得静默改变 Agent 版本和已有输入。

### 6.2 动作与等待

ActionRequest.key 在当前 Run 内唯一标识一次逻辑调用。wait.all 只接受动作 key，不兼用 Action ID；可以引用本批新动作或同 Run 已接管的旧动作。

同一 actions 数组出现重复 key 时，无论请求内容是否相同，整个决策均以 INVALID_DECISION 拒绝，不创建任何部分动作、不消费 frame、不部分扣减预算。跨不同决策重提已接管动作，才适用下方的相同请求复用规则。

每个 dispatch 的 wait.all 必须非空、无重复，并覆盖本批新动作及本 frame 中尚未确定的已有动作，特别是 timeout.pendingActionKeys。即使这些动作在 Driver 求值期间已经完成，也不能按提交时的最新状态缩小覆盖范围；它们的新到事实在新等待中读取。complete 的显式取消路径除外。首版采用批量派发、等待全部指定动作的模型；any/race、任意消息订阅和脱离 Run 管理的后台动作不在本版本内。

已存在 Action 再次出现在 actions 中时，原始请求必须一致；使用已固定请求，不重新改写、解析默认版本或创建 Attempt。只重等旧动作时 actions 可以为空。

等待结果包含成功、失败和取消这些确定结果。results 唤醒携带全部等待结果；timeout 唤醒携带本 frame 已取得的部分结果和 pendingActionKeys，不能丢弃已取得事实。再次等待已完成动作可以重读既有结果，不能重复推进原等待身份。

timeout frame 的事实只有在该 frame 的决策提交后才算已处理。新等待显式再次包含旧动作时，是新的结果读取，不是原等待重复推进；Agent 应通过继续点区分这两种业务意图。首版不单独推送未满足等待条件的部分结果。

all-only 模型的限制：超时后仍在运行的 B 必须继续被等待，新派发 C 虽然可以执行，但 C 单独完成不会立即唤醒 Driver；下一次 timeout 可以携带 C 的部分结果。独立等待动作子集、单动作取消和 any/race 属于尚待讨论的范围扩展，本次修订不通过删除 pending 覆盖义务引入它们。

timeoutMs 省略时采用 Run 固定默认值，null 表示无期限，0 表示立即具备超时资格。deadlineAt 在等待首次提交时计算并持久化，恢复不重新计时。期限到达使超时可以提交；结果与超时以权威条件提交的先后确定唯一 winner，不承诺硬实时唤醒。等待超时不自动取消动作。

### 6.3 完成

complete 明确包含 remainingActions="cancel"，表示结束该 Run 的编排并可靠请求取消尚未终结的动作。取消传播与完成结果必须形成可恢复的持久记录，不能留下失去管理关系的动作。

complete 与 requestCancel 按 9.1 节竞争。已生效的取消使尚未提交的 complete/dispatch 失效，不以 Driver 已经开始求值为例外。Driver 主动返回 cancelled 时，由同一次完成提交固定 source=agent 的取消原因并执行相同的剩余动作清理规则。

Run 可先提交终态，在途动作及其未知外部效果继续可查询；remainingActions 不承诺效果撤销。已经确定的成功或失败 Action 不被重新标记为取消。

Driver 非法决策、校验异常或普通异常导致 Run 暂停并保存原因，不自动发明业务失败结果。Agent 的 succeeded 输出经过 validateOutput；不通过则本次决策不提交。

resumeRun 只适合重新检查或重试暂时性阻塞。相同版本、frame 和输入下永久成立的 Driver 缺陷会再次阻塞；首版只能查询、取消并在修正版本下显式提交新任务，不能暗示 resumeRun 可以热换代码、修改继续点或修复永久故障。

## 7．Capacity 执行与恢复

### 7.1 执行上下文

validateInput 和 validateOutput 是无业务副作用的同步校验器。execute/reconcile 每次调用前由宿主重新注入 deps；依赖工厂只建立运行资源，不暗中完成业务操作。

同一个 Action 的 Attempt 每次获得新身份，checkpoint.revision 跨 Attempt 延续。context.checkpoint 是该次调用开始时加载的快照，初值为 revision=0、value=null。

saveCheckpoint 返回持久确认后的新检查点。调用方必须 await；同一 Context 只允许一个在途保存，竞争保存返回 CHECKPOINT_BUSY。写入绑定当前执行资格，旧 Attempt 即使持有正确 revision 也不能写。

检查点保存的幂等身份和条件写由 SDK/Engine 管理。结果不明时由运行时核对原保存操作，不能要求插件盲目重写；未解决的不确定性通过 TRANSPORT_UNCERTAIN 暴露，并停止该次业务推进。检查点与外部副作用不构成自动事务。

dispose 失败需要记录，但不能把已经提交的业务结果改为未知或触发重复 execute。创建依赖失败若发生在 execute 前，运行时应保留这个未进入业务执行的边界证据。

### 7.2 确定结果与异常

execute 正常返回 Report<CapacityResult>：payload 表示能力明确结束本次业务操作，evidence 保存可选依据，measurements 保存独立指标。failed 同样可能伴随部分副作用，不意味着可以自动重试。成功值、失败结果、元数据和原始观察统一按 7.5 节接纳。

普通异常、AbortError、取消信号及连接中断都不证明未发生效果。已经越过派发边界且无法确定结果时，Action 暂停核对，不能仅按异常名称再次 execute。

成功返回值可 JSON 序列化但未通过 validateOutput 时，保存可持久化观察，并在仍允许结算时确定为 OUTPUT_VALIDATION_FAILED，不自动重新执行。取消或终态已经胜出时不再覆盖，只补充校验失败观察。无法取得完整合法报告时保留可保存的诊断并暂停，不伪造有效输出。

### 7.3 reconcile

恢复已有确定的非取消业务结果时直接复用。cancelled 只确定管理终态，不能证明外部效果；有未知效果时保留核对路径，但不重新 execute。有明确证据尚未越过派发边界时可以派发；越过边界后需要核对。

reconcile 返回 Report<Reconciliation>，evidence/measurements 统一位于外层，不在 payload 重复定义。settled/retryable 必须有可审阅的依据；unresolved 可使用 evidence=null，但必须给出 reason。各分支的核对指标均可持久查询。

| 返回值 | 必须满足的语义 |
| --- | --- |
| settled | 提供已核验的成功或失败结果及依据，结果仍经过输出与权限检查 |
| retryable | 声明已有安全重试依据；是否继续由 Engine 根据取消、预算和资格决定 |
| unresolved | 保存无法确认的原因，暂停核对，不派发新的 execute |

处理回合的模式必须持久固定：automatic-recovery 可在 retryable 后按资格、取消和预算条件继续 execute；recheck-only 仅核对，永不因崩溃重建或返回 retryable 自动升级为可执行回合。普通恢复和只核对入口是不同操作，不改变 retryable 的安全依据含义。

reconcile 应允许重复调用，以查询或资源核验为主。它不能暗中重新执行业务操作。实际继续或补全操作通过后续受管理的 execute 完成。

暂时查询不到结果不构成 retryable 依据；需要提供方对原 Action 的可靠去重，或足以排除旧请求迟到生效的证据。旧租约失效本身不足以证明安全。

如果核验发现外部操作仍在执行，首版返回 unresolved，原因可为 EXTERNAL_STILL_RUNNING；本版本不承诺自动轮询至结束。可以通过 recheckAction 再次安排只核对、不 execute 的处理。没有 reconcile 的能力在效果未知时同样暂停。

### 7.4 能力边界

一个 execute 内部的多次操作仍属于同一个 Action，不自动变成独立受管理步骤。能力作者可通过自己的检查点和核验机制继续，也可由 Agent 拆成多个 Action。

Action ID 可作为外部幂等键，但外部系统必须实际支持其语义。底座的稳定 ID 不会自动使任意外部操作恰好一次。

### 7.5 统一报告接纳流水线

execute、reconcile.settled、resolveAction.settle 以及远端子 Run 结果共同遵守以下规则。统一的是接纳与提交语义，不要求不同来源使用同一个业务校验器。

1. 先认证来源与报告关联。节点报告必须对应已登记的定义、Action 和 Attempt；operator 需要管理权限；remote 必须与唯一子 Run 的权威终态一致。未经认证或伪造关联的报告直接拒绝，不能污染业务观察。
2. 检查受限制 JSON、报告结构和数据大小。execute/operator 只允许 CapacityResult，reconcile 先检查 Reconciliation 联合结构；remote 允许完整 Outcome。结构错误不能伪造业务失败或构成安全重试依据。
3. 对结构有效的 succeeded.value 按 Action 固定目标版本的 validateOutput 验证：kind=capacity 使用 CapacityDefinition，kind=agent 使用 AgentDriver。校验代码在持有该定义的节点执行；remote 可以按下文复用子 Run 的持久校验证据。failed 校验 Issue 结构，cancelled 校验管理字段，不将它们送入成功输出校验器。已接管的执行报告缺少校验器时保留并暂停验证；operator 命令接纳前缺少校验条件按 9.2 节拒绝，均不能跳过约束。
4. 构造结构化 ActionObservation，保留报告、依据、指标及 validationError。通过身份关联的旧 Attempt 报告仍可形成非权威观察；失去执行资格不能成为丢弃迟到事实的理由。
5. 在权威条件提交中重新检查执行资格、取消和终态，按 9.1 节决定是否采用结果。可接纳观察、管理结果、通知和必要历史一致提交，不能先通知 Agent 再保存结果。

| 报告情况 | 统一处理 |
| --- | --- |
| 结构有效且成功值校验通过，或结构有效的失败结果 | 保存观察；有权且未被取消/终态阻止时原样结算，acceptedAsOutcome=true |
| 结构有效的成功值不满足业务输出约束 | 观察保留原 succeeded、validated=false、acceptedAsOutcome=false；若仍可结算，合成 failed/OUTPUT_VALIDATION_FAILED，并通过 sourceObservationID 关联；绝不自动重试 |
| 插件返回非法 Report/CapacityResult/Reconciliation 或非 JSON 内容 | 保留有限诊断，validationError 标记 RESULT_CONTRACT_VIOLATION；仅当前有资格、未取消且未终态的回合可使 Action 暂停。旧报告和已有终态只追加诊断，不改变权威状态，不重新 execute |
| operator 提交非法公开请求结构 | INVALID_ARGUMENT/rejected，不创建观察、不改变 Action；合法请求中的业务成功值校验失败则与其他来源一致处理 |
| execute/reconcile 的固定输出校验器或策略缺失 | VERSION_UNAVAILABLE，保留待验证报告/观察并暂停；恢复后验证同份报告，不重新 execute |
| operator 的必要校验节点或策略在准备期限内未恢复 | 按 4.4 节以 VERSION_UNAVAILABLE/rejected 终结命令，不改 Action、不创建业务观察；原报告留在命令记录，不再后台结算 |
| 已取消、已有终态或报告者已失去执行资格 | 保存合法的迟到观察和证据，不覆盖管理结果；取消后的确定效果核对可清除对应未知原因 |

RPC 身份和权限拒绝在任何业务接纳之前生效；操作已取得合法来源后，输出约束失败不能被当作可重试异常。若报告者权限已撤销，应由受控服务端路径核对可信的既有执行记录；无法验证的来源不进入业务观察，保留效果未知原因，不能为保存观察给旧执行者恢复权限。

协调端不执行插件函数。节点验证结论必须关联当前轮次及分配、固定 Ref、确切报告、主体及对应 Action/Attempt 或命令；它不派发 execute、不消耗执行次数。未经校验不能提前结算。节点暂缺或尚未返回校验结论按 4.4 节有界等待；只有能确认尚未提交时才可到期拒绝，提交仍未知时保持 pending/uncertain。

remote 成功值复用唯一子 Run 在完成事务中保存的固定 Agent Ref、确切 Outcome/输出及已通过的校验结论，无需再调用一次 validateOutput。协调端必须验证该证据与父 Action 的固定目标和子 Run 映射一致；它仍经过来源、结构、当前权限、取消与终态条件检查。节点自行声称“已校验”或目录中存在 Ref 都不能替代该持久证据；证据不完整时暂停核对，不改值、不重建子 Run。

报告去重身份由运行时维护：execute/reconcile 按 Action、Attempt、phase 绑定一次返回报告，operator 按请求身份，remote 按子 Run 及其终态版本。相同身份同内容重投复用 observationID；相同身份不同内容记录协议冲突，不以最后返回覆盖。

## 8．请求改写、校验与授权

HostPolicy 是可选的宿主扩展接缝，不要求首版交付具体 Hook 能力实现。rewrite 必须可重复、同步且无外部 I/O；需要模型或检索的准备工作应先通过 Action 完成。

请求准备顺序为：保留原请求 → 按装配顺序 rewrite → 解析目标版本 → 固定配置和策略版本 → 校验最终输入 → 授权 → 原子接管。

这是逻辑顺序，不要求把远端调用放进数据库事务。准备可以经内部 RPC 完成，最终接管仍由单次权威条件提交完成：

| 阶段 | 必须满足的契约 |
| --- | --- |
| 发起节点准备 | 用本节点选定策略改写，保留原始请求和策略 Ref/config；不产生业务副作用 |
| 权威候选解析 | 从持久定义目录和默认版本指针取得候选固定 Ref；记录所依赖指针的 revision |
| 定义校验与预授权 | 在持有对应定义/策略代码的节点或校验服务验证最终输入；校验结论必须可信地绑定 frame、所属 Run、认证主体及完整 PreparedActionRequest，包括 key/kind/target/input/config/policies，不能跨动作或配置复用 |
| 原子接管 | 检查 frame、预算、请求身份、服务端权限、准备结论及指针 revision；共同提交继续点、Action、wait、可靠待办及适用的唯一子 Run |
| 执行前 | 再次加载固定版本做输入及权限检查，成功后才能记录 execute 派发 |

发起节点不要求安装所有远端能力的校验函数，协调端不直接执行插件代码；内部准备结论可通过服务端作业身份、认证节点及完整载荷关联实现，不要求额外的密码学签名协议。最终接管时依赖的默认指针已经变化，则丢弃未提交候选并重新准备，不能悄悄使用未经校验的新版本，也不能提前扣预算或消费 frame。已接管请求的重放先找回固定记录，不重新准备。根 submit 的同类纯校验使用命令身份绑定完整请求，见 4.1 节。

rewrite 可以改变 target、input 和 config，但不能改变 key 或 kind。每次改写后都重新做结构检查。策略取得的是只读数据，不能通过对象突变绕过最终检查。

authorize 在 admission、execution、reconciliation 阶段分别检查权限，接管时通过授权不代表未来授权不可撤销。宿主回调只收紧权限，不能放宽协调域的服务端授权。

恢复已接管 Action 时重用 PreparedActionRequest，不重新运行 rewrite。执行节点必须按动作保存的每个策略 Ref 和 config 加载对应定义并重新授权；缺少任何固定策略时暂停并报告 VERSION_UNAVAILABLE，不能静默省略。另叠加当前域和节点的收紧授权；相同 Ref/config 可去重，所有授权结果按共同允许处理。

执行节点重新校验及授权同一固定请求。固定能力或策略版本没有可用节点时保留等待或暂停原因，不静默替代版本。

## 9．取消与受控核对

### 9.1 取消与终态竞争

requestCancel 的首次有效持久提交使 Run 停止接受新的业务推进，固定 cancellation，隔离旧推进资格并可靠登记取消传播。方法返回当时的 RunView；取消请求接管与 Core 取消收尾可以是两个可恢复的控制步骤。

Engine 直接完成取消收尾，不创建新的 Driver frame，不依赖 Agent/Capacity 版本在线、业务预算或未知效果核对。仍需核对 Core 未决交接并采用合法迁移，不能直接篡改快照。调用方要运行业务清理时，应在任务编排中事先表达；首版取消入口不承诺运行 Agent 自定义清理代码。

| 对象与权威提交顺序 | 必须确定的行为 |
| --- | --- |
| Run 的 complete 先提交，后到取消 | 保留原终态；取消命令成功返回原状态但无业务效果，不改 cancellation |
| Run 的取消接管先提交，旧 frame 随后提交 dispatch/complete | 拒绝旧业务决策，Engine 收尾为 cancelled；不等待动作效果核对 |
| Run 尚未开始、已等待、已 blocked 时取消 | 同样可通过运行时控制路径终结，不能因原阻塞无法取消 |
| 多个不同 requestKey 的取消竞争 | 首个有效 CancellationInfo 固定，包括 reason=null；后续仅返回状态和记审计，不重复夺权或重置收尾 |
| Action 的确定 succeeded/failed 先提交，后到取消 | 保留 Action 结果，不反向改成 cancelled |
| Action 的 cancelRequested 先提交，后到执行/核对结果 | 结果仅作观察，不能成为 succeeded/failed 管理结果；Engine 随后结算 cancelled |
| Action 已提交取消终态，后到报告或再次核对 | 只补充观察、指标和依据，不重新 execute，不改终态 |
| Run 取消先于创建 Agent Action 的 dispatch | 旧决策被拒绝，不创建 Action 或子 Run；不存在独立迟到 Invoke 再创建子 Run 的步骤 |
| 子 Run 已随父 dispatch 创建，父 Action 取消先于子结果提交 | 保持唯一映射，可靠传播取消；子 Run 既有终态保持，父 Action 的后到子结果只作观察 |

Run 取消与其下所有尚未终结 Action 的取消意图必须在同一可恢复边界建立，之后的批量传播可重复执行。所有新的派发、检查点写入和业务决策提交都要检查生效的取消；此前已经发出的外部请求或已经越过派发边界的旧请求仍可能产生效果，不作物理撤销承诺。

cancelRequested=true 必须有非空 CancellationInfo 对象；它的 reason 本身可以为 null。派生取消使用 source=parent/completion 并保留各自首个有效原因；Driver 主动取消使用 source=agent。Run 的非取消完成仍可对剩余 Action 发出 source=completion 的取消，不把 Run 本身标成已取消。

取消传播沿持久父子关系处理，不能通过重建调用实现。遇到已完成子 Run 时保留其终态，但仍要恢复该子 Run 先前登记的后代清理记录，不能遗留更深层在途动作。重复传播不得改原因、重复夺权或创建第二个子 Run。

### 9.2 管理操作的适用状态

resumeRun 只解除 Run 自身的暂时性阻塞，不改变继续点、Agent 版本、frame、事实或预算；Action 阻塞不会因为 resumeRun 被暗中清除。依赖结果仍未取得时，不制造唤醒。永久性 Driver 缺陷按 6.3 节处理。

recheckAction 和 resolveAction 在首版只接受 kind=capacity。kind=agent 返回 INVALID_ARGUMENT，管理方通过 remoteRunID 查询/恢复/取消子 Run 或处理它自己的 Capacity Action；具体规则见第 11 节。

recheckAction 原子保存只核对请求后返回 ActionView，recheckRequested=true 表示排队而非完成。队列接管时将该标记清除，并持久绑定 recheck-only Attempt；恢复这个 Attempt 不能升级为可执行模式。unresolved/retryable 或核对失败后保存原因，下一次核对使用新的请求身份；同一请求重放返回原回执，不再次排队。

| 目标状态 | resumeRun | recheckAction | resolveAction |
| --- | --- | --- | --- |
| Run 未终结且自身 blocked，未取消 | 按 revision 解除该阻塞并允许重新核查/推进 | 按具体 Capacity Action 状态判断 | 按具体 Capacity Action 状态判断 |
| Run 已终结或取消已生效 | RUN_TERMINAL，不重新推进 | 仍可核对遗留 Capacity 效果 | 只允许下述确定结果补录，不能重新执行 |
| Run 未 blocked | STATE_CONFLICT | 按 Action 状态判断 | 按 Action 状态判断 |
| Capacity Action blocked、未终结、无核对排队/在途回合 | 不代替动作处理 | 支持 reconcile 时排队，否则 RECONCILIATION_REQUIRED | settle 接纳确定报告；allow_retry 需安全依据及剩余执行预算 |
| Capacity 核对已排队或仍有有效处理回合 | 不重复夺取动作资格 | STATE_CONFLICT；原请求键重放除外 | STATE_CONFLICT，先等待或核对原处理结果 |
| Capacity Action 已 cancelled、仍有未知效果 | 不恢复 Run | 允许只核对；任何报告均不改取消终态 | 允许 settle 仅追加有依据的观察；禁止 allow_retry，返回 ACTION_TERMINAL |
| Capacity Action 已确定且无核对原因 | 不恢复 Run | ACTION_TERMINAL | ACTION_TERMINAL |
| Action kind=agent | 可按其子 Run 状态调用 | INVALID_ARGUMENT | INVALID_ARGUMENT |

只核对回合中，settled 按统一流水线结算未终结动作或补充取消后的观察；retryable 保持暂停并记录建议，不 execute；unresolved 保持原因。正常结束或重新暂停时 recheckRequested=false。没有 reconcile 时不伪造查询结果。

resolveAction.settle 的 result、evidence 和 measurements 由运行时规范化为 Report<CapacityResult>，遵守 7.5 节；人工报告不绕过输出校验。allow_retry 只授权原 Action 再次执行，仍受固定版本、取消、执行预算和资格约束，依据必须能排除不安全的旧请求迟到效果。Run 已终结时不允许再次 execute；确定报告仍可补录为观察而不重新推进 Run。

模型专用扩展 `allow_model_retry` 必须携带 `acceptDuplicateCharges: true`，不改变 `allow_retry` 对最近完成的 recheck-only/retryable 安全证明的要求。协调端 `modelRetryTargets: Ref[]` 默认空，只能列入不执行托管工具的精确模型 Capacity Ref，不支持前缀匹配。管理员与原业务主体仍须有相应权限；Action 曾 execute、仍 blocked、未终结、无排队或在途回合，Action/Run 未有效取消且 Run 未终结、执行预算有余。最近完成的 recheck-only 必须有匹配当前 Attempt、来源可信且结构有效的 unresolved 原报告，否则 RECONCILIATION_REQUIRED；不在白名单或权限不足返回 FORBIDDEN。

沿用 requestKey/actionID/expectedRevision/evidence，evidence 记录核对经过和批准原因。批准记录原报告、操作者及重复计费、迟到完成、输出差异的明确风险接受，不声明原请求未执行。一次批准仅排队原 Action 的一次 execute，认领和 execute intent 前复核权限、白名单、取消及预算，并原子消费授权；同键重放不增加派发。固定请求、绑定、executionCount 和迟到观察规则不变，新的未知结果须重新核对、重新批准。旧协调端严格拒绝未知分支，不降级为 allow_retry 或重新 submit。

`resolveAction.legacy_report` 是旧 Attempt 原报告上限未知时的受控入口。仅允许关联 `action.report_limit_unknown`、原 Attempt 的限制为 NULL 且处理状态为 deferred 的报告；`reportID`、`attemptID`、`phase`、当前 Action revision 和小写十六进制 `reportDigest` 必须匹配，摘要是原 `{kind:"report",value:原报告}` 的 canonical JSON UTF-8 字节的 SHA-256。`maxValueBytes` 是本次兼容处理采用的限制，`basis` 区分登记的旧配置和管理员明确批准的兼容策略，`source` 与 `scope` 记录依据来源和适用范围；这些是管理员提交的证据，系统不声称已独立验证历史配置。处理报告、业务值和 evidence 时均检查该限制。命令及管理 evidence 留存审计，不将该值写为原 Attempt 的历史限制。

该入口只处理 execute 的确定结果和 reconcile 的 settled 确定结果；其他 reconcile 报告仍保留待进一步核对，不授予重试。有效处理资格尚存或其他回合在途时拒绝；成功输出仍经过固定定义和策略校验，提交时再次检查权限、revision、原报告和 deferred 状态，原子保存报告观察、适用结果及命令回执。观察保留原 Attempt 和原报告。若 Action 或 Run 已终结、取消已生效，或原 Attempt 已被替换，只补录观察，不改变终态或恢复执行资格；同键重放返回原回执。此入口不会创建执行 Attempt 或重新 execute。

settle 初次通过权限、revision 和状态检查后，可以持久保存 pending 命令并向持有固定定义/策略的节点分配纯校验作业；不创建 Capacity Attempt、不运行 execute/reconcile。校验结束后再次检查命令仍待处理、当前权限、expectedRevision 与状态，再按 7.5 节原子提交观察/适用结果和 applied 回执。业务成功值不合 schema 时按统一规则保存原观察、合成 OUTPUT_VALIDATION_FAILED，命令本身 applied 并返回 ActionView。

必要校验节点/策略暂缺时按 4.4 节等待，准备期限到仍未就绪才以 VERSION_UNAVAILABLE/rejected 结束命令；校验期间 revision 或状态发生冲突时按对应错误拒绝，不修改 Action 或观察。原始报告保留在命令记录，迟到校验作业被隔离，不能在 rejected 后后台结算。同键重放返回原拒绝；恢复条件后需根据新状态另发新命令。已取消且仍有未知效果的 Action 如在初次检查时符合表中条件，仍可补录观察，不能借此再次 execute。

所有管理操作先验证权限和原请求回执，再检查 expectedRevision 与状态。版本冲突返回 REVISION_CONFLICT，状态不适用返回 STATE_CONFLICT 或表中的终态错误。命令若因 revision/状态被拒绝，不修改 Action 观察或结果，可在命令审计保留所提依据；旧执行者的迟到报告适用独立观察通道。

evidence 必须有非空、可审阅的内容，recheckAction.reason 为非空原因，均记录操作者身份和时间；说明文字本身不构成外部安全证明。

## 10．版本采用与回退

getVersion 对尚未建立默认指针的已授权目标返回 ref=null、revision=0、evidence=null、updatedAt=null；新指针的 adoptVersion 使用 expectedRevision=0。

adoptVersion 只接受已登记的固定 Ref 和评估依据。采用后影响后续默认版本解析，已经接管的 Run、Action、继续点和检查点保持旧版本。回退就是再次采用已登记的旧 Ref，无单独绕过条件提交的 rollback 入口。

定义目录和在线节点登记是不同记录：成功登记过的 Ref 及必要定义元数据持久保留，节点下线或协调服务重启不删除目录。旧版本可以在节点离线时被回退采用，实际准备/执行所需代码不可用时再明确等待或暂停。

全新协调域中的未知 Ref 仍不能凭字符串被采用；首版可先启动节点完成定义登记，再执行采用，随后按部署计划停止或切换节点。本稿不新增离线上传定义代码的接口，也不把默认指针存在误报成已有可执行节点。

v1 的治理对象是 Agent 和 Capacity 定义版本；不自动修改 Harness 源码，不热替换在途任务的状态解释。能力和继续点的不兼容变化需要新版本，已有状态的迁移协议留待后续。

## 11．跨节点 Agent 调用

Agent 互调使用 kind="agent" 的 ActionRequest。发送方不手工创建接收方 Run；共享协调库在父 dispatch 的同一事务中接管 Action、创建唯一子 Run、保存映射和待执行记录。按 `(runID,key)` 复用原 Action 及 remoteRunID，不能在后续投递步骤再创建第二个子 Run。

目标只在注册、寻址和访问策略允许的共享协调域内可调用。注册同一 SDK 不构成自动互信、任意地址访问或跨独立域互通。

接收方使用固定目标版本，继承根任务预算。Accepted 只表示持久接管。子 Run 完成、其输出校验证据和父 Action 的 remote 观察/适用结算在同一事务提交；父 Action 已取消时只追加观察。已授权客户端直接取消子 Run 也产生其权威 cancelled，父 Action 按同样规则接纳该结果，父 Run 再决定业务结果。

等待读取持久动作事实；早到结果在新等待建立时检查，重复通知及乱序节点报告不重复消费事实或推进同一等待。可靠性依靠唯一约束、持久事实、工作认领及提交回执，不要求额外的 inbox/outbox 表或取消墓碑。

| kind=agent 的记录或操作 | 首版规定 |
| --- | --- |
| latestAttempt / executionCount / checkpoint | latestAttempt=null、executionCount=0、checkpoint={revision:0,value:null}；消息投递不是 Capacity execute 尝试 |
| recheckRequested | 始终 false；通过子 Run 权威记录、持久事实及内部 Query 恢复关联，不运行 Capacity 核对 |
| 业务结果 | 仅来自唯一子 Run 的权威 Outcome，以 source=remote 的结构化观察经过 7.5 节接纳，允许 cancelled |
| 子 Run blocked | 父动作继续未终结并等待；通过 remoteRunID 查询原因，管理方在子 Run/其 Capacity Action 上处理，不能伪造父动作成功 |
| 重复逻辑 Invoke、恢复和结果查询 | 找回同一个 remoteRunID 和已提交事实，不创建第二个子 Run，不按 Capacity 的 allow_retry 重新执行 |
| 父动作取消 | 可独立提交管理取消并可靠传播；不等待子 Run 完成，后到子结果只补充观察 |
| recheckAction / resolveAction | INVALID_ARGUMENT；不调用不存在的 Capacity reconcile，不允许手动 settle 父 Agent Action |

Agent Action 的业务结果由子 Run 驱动，管理性取消适用 9.1 节例外。父动作确定 cancelled 不证明子 Run 下全部外部效果已确定；遗留效果仍通过其子树的动作观察和核对入口查询。子 Run 的普通业务失败可成为父动作 failed，Agent 再决定整个父 Run 的业务结果。

公开接入使用 Action 和任务查询。Invoke/Accepted/Result/Cancel/Query 保留为运行时内部逻辑语义，首版同库实现不强制把它们拆成网络消息；节点认领、报告和查询仍经过认证、持久去重及响应恢复。普通调用方不能伪造接收方结果或修改发送身份。

## 12．公开 RPC 绑定（候选）

为了使本稿可以指导客户端实现，首版建议提供 HTTP JSON 绑定；这是待审阅的协议选择，不是对现有实验 HTTP 接口的原样冻结。

- ConnectOptions.endpoint 为服务根 URL，例如 `http://127.0.0.1:4317`；公开请求发送到 `POST /v1/rpc`。
- Content-Type 为 application/json，UTF-8 编码；认证通过 `Authorization: Bearer <tokenProvider返回值>`，凭证不写入参数、运行记录或错误日志。
- tokenProvider 可被再次调用以取得新凭证；服务端按当前主体、角色、定义及操作授权检查每次调用，默认拒绝未授予权限。client 仅访问持久原主体对应的根任务树；admin 按静态配置的可管理主体集合或 `*` 操作任务，仍需对应操作权限，不提供通用逐 Run/Action ACL。域级版本采用单独授权，不由任务主体范围隐式授予。命令回执与 cursor 仍绑定各自调用主体，管理其他主体的任务不构成读取其命令回执的权限。
- 参考配置由宿主提供静态凭证及主体映射，不要求首版自建凭证签发服务；TLS、配置生效与撤销机制在 DESIGN.md 中说明。
- 单次 RPC 的 requestID 用于传输关联，可以在重传时变化；持久 requestKey 必须保持不变。
- 首次 session.getInfo 握手允许 binding=null；其他请求以及已建立 Session 的后续请求必须携带固定绑定。服务端通过认证校验主体，不能信任 binding 自报身份。
- session/createNode/start/stop/close/register 等本地装配操作不属于公开任务 RPC；SDK 的内部节点通信另行实现，不能通过公开端点认领或修改执行资格。

公开响应分块是显式协商的传输版本，不更改 `harness/1` 逻辑 envelope 和 SDK 返回值。支持该传输的客户端使用 `harness-fragment-version: 2` 及其 Session 的响应预算发起请求；服务端可返回原 JSON，或返回带版本、快照身份、偏移、总长度及 SHA-256 摘要的二进制响应片。续片经 `POST /v2/response-fragment`，每次重新认证并检查原操作及冻结结果的当前权限，不能重新执行原变更。客户端必须核对所有片的身份、顺序、长度和摘要，完整重组并验证原 requestID、绑定和逻辑 envelope 后才向调用方返回。任一片失败不能返回部分成功；变更可能已提交时按 uncertain 处理并沿原 requestKey 恢复。临时片快照失效或协调端重启后不能与新结果拼接；重新调用遵守原请求的幂等规则。旧客户端和不支持分块的服务保持原 JSON 协议，旧客户端对超出其响应能力的单项得到明确错误。

```ts
export interface PublicRPCMap {
  "session.getInfo": { params: Record<string, never>; result: DomainInfo };
  "client.submit": { params: SubmitRequest; result: SubmitReceipt };
  "client.getRun": { params: { runID: string }; result: RunView };
  "client.getRunByRequestKey": { params: { requestKey: string }; result: RunView | null };
  "client.getAction": { params: { actionID: string }; result: ActionView };
  "client.listActions": { params: PageRequest & { runID: string }; result: Page<ActionView> };
  "client.requestCancel": { params: CancelRequest; result: RunView };
  "client.getCommand": { params: { requestKey: string }; result: CommandView | null };
  "client.getVersion": { params: VersionQuery; result: VersionPointer };
  "client.getHistory": { params: HistoryRequest; result: Page<HistoryRecord> };
  "admin.resumeRun": { params: ResumeRunRequest; result: RunView };
  "admin.recheckAction": { params: RecheckActionRequest; result: ActionView };
  "admin.resolveAction": { params: ResolveActionRequest; result: ActionView };
  "admin.adoptVersion": { params: AdoptVersionRequest; result: VersionPointer };
}
export type PublicMethod = keyof PublicRPCMap;
export type RPCRequest = {
  [M in PublicMethod]: {
    protocolVersion: "harness/1";
    requestID: string;
    binding: M extends "session.getInfo" ? SessionBinding | null : SessionBinding;
    method: M;
    params: PublicRPCMap[M]["params"];
  }
}[PublicMethod];
export type RPCResponse<M extends PublicMethod = PublicMethod> =
  | { protocolVersion: "harness/1"; requestID: string; binding: SessionBinding; ok: true; result: PublicRPCMap[M]["result"] }
  | { protocolVersion: "harness/1"; requestID: string | null; binding: SessionBinding | null; ok: false; error: ErrorInfo };
```

正常解析的 RPC 以 HTTP 200 返回成功或领域拒绝 envelope。无法解析的请求用 400，未认证用 401，访问禁止用 403，超出请求体上限用 413，不兼容协议用 426；能够构造 envelope 时仍返回相同错误结构。无法取得 requestID 时返回 null。

未知方法、字段类型错误及不符合本版本的必填字段返回 INVALID_ARGUMENT；公开信封和公开结构中的未知字段必须拒绝，不能静默丢弃改变请求含义。input/config/state/evidence/details 等 Json 扩展值的业务字段由对应定义校验，不按信封字段白名单处理。未来增加可选字段需先完成协议兼容设计，不以旧服务忽略未知字段作为默认前提。

连接中断、响应不可解析、超时或缺少有效 envelope 时，SDK 不得推断变更已经拒绝；返回 TRANSPORT_UNCERTAIN。只读操作可以重新查询，变更操作必须沿用原 requestKey。服务端 INTERNAL_ERROR 只有能够确认没有提交时才标 rejected，否则标 uncertain。

CallOptions.signal 和 timeoutMs 只控制本次调用的等待，不能取消 Run。在确认尚未发送请求时中止可以报告 CALL_ABORTED/rejected；请求已可能到达服务端时必须报告 uncertain。业务取消使用 requestCancel。

## 13．错误处理要求

| 类别 | 代表错误 | 调用方应如何处理 |
| --- | --- | --- |
| 请求或权限拒绝 | INVALID_ARGUMENT、UNAUTHENTICATED、FORBIDDEN、PROTOCOL_MISMATCH、SESSION_MISMATCH | 修正调用或权限；不自动改键制造新任务 |
| 身份冲突 | REQUEST_CONFLICT、DUPLICATE_DEFINITION | 检查是否错误复用身份或版本 |
| 并发冲突 | REVISION_CONFLICT、CHECKPOINT_BUSY | 读取当前状态，避免覆盖；检查点由运行时核对 |
| 状态或运行限制 | RUN_TERMINAL、ACTION_TERMINAL、STATE_CONFLICT、LIMIT_EXCEEDED、NODE_STATE_INVALID | 按当前状态处理，不能绕过限制继续写入 |
| 缺少推进条件 | VERSION_UNAVAILABLE、RECONCILIATION_REQUIRED | 保存原因，恢复依赖或走受控处理入口 |
| 失去执行资格 | EXECUTION_FENCED | 停止新的外部操作，不把迟到观察当权威结果 |
| 结果未知 | TRANSPORT_UNCERTAIN，或 disposition=uncertain 的其他错误 | 查询原请求和记录，保持原身份 |

业务能力的失败使用 Outcome.failed.error，其 code 是能力自己的业务错误码。它与 HarnessError 的基础设施错误分开。错误文本供诊断，程序判断使用 code 和 disposition。

结果未知后的查询是恢复手段，不保证协调实例故障期间立即可用。共享存储被冻结或无法取得权威读取时，握手与业务查询也可以返回 uncertain；调用方保留原 requestKey/runID，不改键重建任务。宿主必须仍能通过独立于业务 RPC 的诊断入口定位未决 operationID、受影响 Run 和隔离范围，并受控恢复协调实例；不能把诊断状态或新代次当成安全重试证明。健康存储下的单 Run 隔离不得阻止其他 Run；共享存储冻结时首版允许实例级停止，具体机制和宿主入口见 DESIGN D09。

## 14．最小使用示例

当前 private 包已实现下例所用的公开入口、受管理执行、查询和分页；可实际构建运行的隔离调用端与节点端见 [T21](../../examples/t21/README.md)。下例要求协调服务已启动，凭证同时具有所需 client/worker 权限，并允许这些固定定义和 nodeID；不提供正式业务策略。完整证据与未验证边界见 [验收索引](ACCEPTANCE.md)。验收完成不等于本讨论稿已正式发布或冻结。

```ts
export async function example(): Promise<void> {
  const session = await connectHarness({
    endpoint: "http://127.0.0.1:4317",
    tokenProvider: () => "replace-with-host-supplied-test-token",
  });
  const node = session.createNode({ nodeID: "example-node", concurrency: { runs: 1, actions: 1 } });

  node.registerCapacity({
    ref: { id: "test.echo", version: "1" },
    validateInput() {},
    validateOutput() {},
    async execute(input) {
      return {
        payload: { kind: "succeeded", value: input }, evidence: null,
        measurements: [{ name: "test.calls", value: 1, unit: "call" }],
      };
    },
    async reconcile() {
      return {
        payload: { kind: "retryable" },
        evidence: { reason: "pure echo has no external effect" }, measurements: [],
      };
    },
  }, { create: () => null });

  node.registerAgent({
    ref: { id: "test.agent", version: "1" },
    validateInput() {},
    validateOutput() {},
    advance({ continuation, run, wake }) {
      if (continuation.entry === "start") {
        return {
          kind: "dispatch", continuation: { entry: "finish", state: null },
          actions: [{ key: "echo", kind: "capacity", target: { id: "test.echo", version: "1" }, input: run.input, config: null }],
          wait: { all: ["echo"], timeoutMs: 30_000 },
        };
      }
      if (wake.kind === "results") {
        return { kind: "complete", outcome: wake.facts[0].outcome, remainingActions: "cancel" };
      }
      return {
        kind: "complete", remainingActions: "cancel",
        outcome: { kind: "failed", error: { code: "WAIT_TIMEOUT", message: "echo did not finish in time", details: null } },
      };
    },
  });

  await node.start();
  // Persist this key in the calling application and reuse it if the response is lost.
  const request: SubmitRequest = {
    requestKey: "example-run-1", agent: { id: "test.agent", version: "1" },
    input: { message: "hello" }, config: null,
  };
  const receipt = await session.client.submit(request);
  const snapshot = await session.client.getRun({ runID: receipt.runID });
  // snapshot may still be running; query again or inspect its actions/history.
  void snapshot;
  await node.stop({ mode: "drain", timeoutMs: 30_000 });
  await session.close();
}
```

## 15．与现有实验的差异及待审阅决定

现有实验验证了继续点、动作身份、恢复、取消和跨机消息等运行路径；它的 RuntimeAPI、RunRecord、Lease 和 Core 内部类型不是本文公共 SDK 的导出承诺。

实现本文时至少需要核对并补齐：主体范围的幂等键及命令查询、根输入/人工报告的节点校验、固定 frame 输入及次数上限、明确的等待 key、取消终态与外部观察的分别查询、可表达确定失败的 reconcile、同库父子提交、公开错误与节点生命周期，以及本文候选 RPC 绑定。此前测试结果不能直接算作这些新增接口已经通过验收。

### 15.1 本轮修订与后续验收

v0.2 建立取消竞争、结构化观察、持久指标及统一报告接纳规则；v0.3 增加接管前校验、frame 预算、同库父子提交及高水位分页。v0.4 补齐有界准备轮次、暂缺节点等待及显式恢复、取消后核对触发策略，收敛为按主体授权，并明确 start/resume 与新 frame 的提交关系。内部改派、Core 换代和句柄回收机制归 DESIGN，实施顺序及验收归 TASKS。五模块结构、Core 四态和具体策略后续实验范围保持不变。

以下是正式实现必须执行的契约验收场景，不是本文类型检查已经证明的运行保证：

| 场景 | 验收断言 |
| --- | --- |
| complete 与 requestCancel 两种提交顺序 | complete 先提交保留原结果；cancel 先提交则旧 dispatch/complete 被拒绝，取消收尾不等外部核对 |
| 两个取消原因竞争及重投 | 首个有效原因固定，包括 null；后续不重复夺权、不覆盖终态 |
| 动作结果与取消竞争 | 结果先提交保留结果；取消意图先提交则后到结果仅观察，最终取消 |
| 取消后外部成功 | 管理结果仍 cancelled；结构化 result=succeeded、证据和指标可查询，acceptedAsOutcome=false |
| execute/reconcile/operator 的同一无效成功值 | 使用固定目标的相同输出约束；均保留原报告，允许结算时合成 OUTPUT_VALIDATION_FAILED，不重试；取消后仅观察 |
| 非法报告结构、非 JSON 和伪造来源 | 拒绝伪造来源；当前合法来源的契约违规暂停并保存诊断，不捏造失败或安全重试依据 |
| 取消与同库子 Run 创建/结果竞争 | 取消先于 dispatch 则不创建；dispatch 先则映射唯一，后到子结果只观察 |
| 对 Agent Action 调用核对/人工结算 | 明确拒绝，管理应沿 remoteRunID 进入子任务，不伪造父动作结果 |
| recheck-only 回合崩溃并恢复 | 继续只核对；retryable 不引起 execute，取消结果不被覆盖 |
| timeout 求值期间又到结果 | 原 frame 不消费新事实，新等待保留 pending 覆盖并读取新到事实 |
| 同批重复 key、部分准备失败或预算超限 | 整批无部分接管、无部分扣预算，既有记录保持完整 |
| 更换能力后对比指标 | 业务输出及 Fact 不变；各份观察的指标可独立持久查询，报告重投不重复记录 |
| 默认指针在准备与提交间变化 | 条件提交失败并重新准备；不会采用未校验新版本或创建重复 Action |
| 旧节点返回错误或不符合 schema 的报告 | 可以记诊断，但不能阻塞新所有者或覆盖其权威结果 |
| 根输入非法或暂缺校验节点 | 非法输入立即拒绝；已知版本在准备预算内等待，超期不创建 Run 并确定拒绝，迟到作业不能复活命令 |
| operator 校验与响应丢失 | 通过原命令找回 pending/确定回执；拒绝后不后台结算，不运行 execute/reconcile |
| 子结果校验复用 | 只接受同 Ref/确切 Outcome 的子 Run 持久完成证据，不依赖校验节点继续在线 |
| 空动作/立即超时/已完成动作热循环 | 新 frame 受 maxFrames 限制，同 frame 重试不重复扣，耗尽仍可取消和核对 |
| 动作分页期间更新与新增 | 固定创建成员集合，字段按每页当前值；不写全量查询副本、不混入新动作 |
| 断连、续期丢包和协调端重启 | 未确认续期不延长本地期限；仍有效资格可核验后续行，过期或已隔离资格不复活 |
| 纯校验改派、指针变化及轮次重启 | 总期限不重计，只有当前分配结论有效；resume 后旧轮次结果不能推进 |
| 准备超期后节点恢复 | 原 frame/候选/事实保留，节点上线不自动推进，显式 resume 重新准备且不增加 frameCount |
| 取消后未知效果与租约过期 | 普通扫描不自动 reconcile/execute；显式核对可恢复为原 recheck-only，迟到事实保留 |
| 管理其他主体的任务 | 同时满足管理主体范围及操作权限，不开放其他主体命令回执，也不隐式授予域级版本采用 |

### 15.2 仍待讨论的取舍

本稿提出、仍需讨论确认的选择为：

1. 显式继续点 Driver 作为首版基础协议；await 风格包装后续建立在同等提交与恢复保证上。
2. wait 只按同 Run 动作 key 等待全部结果；complete 明确取消其余未终结动作。
3. reconcile 保持 settled/retryable/unresolved 三种判断；外部仍运行时先暂停，不承诺自动轮询。
4. 采用 HTTP JSON 的公开 RPC 绑定；节点内部通信仍是 SDK 实现细节。
5. 幂等必需记录保留至显式域重置，首版不引入自动过期协议。
6. 根输入接管前校验；operator 在校验完成和条件提交前保持 pending。已知版本暂缺节点时按 4.4 节有界等待，拒绝后不再后台继续；frame 准备超期由显式 resume 恢复。
7. 同库子 Run 创建与结果关联直接事务提交；动作列表冻结成员范围、字段取当前页读取值，历史冻结序列高水位。

以上属于待审阅的契约草案，不改变 SPEC 的首版底座范围，也不选择具体上下文或记忆策略。
