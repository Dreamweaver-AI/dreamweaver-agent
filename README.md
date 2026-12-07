# DreamWeaver Agent SDK

状态：T01–T24 已按各自适用的正式证据结项，P5 达到约定出口。逐项分支和历史适用性见 [V01–V40 索引](doc/v1/ACCEPTANCE.md)，启动、升级、一致备份、离线隔离恢复与新域操作见 [运维手册](doc/v1/OPERATIONS.md)，本轮有限实测及限制见 [T24 报告](doc/v1/reports/t24-2026-11-05.md)。首个 SDK 分发版本为 `@dreamweaver_ai/agent@0.1.0`，需要 Node.js 24 和 ESM，生产 v4 保持关闭。

## 本地快速开始

需要 Node.js 24，使用 ESM。安装依赖后，可以直接运行不需要模型账号的最小 Agent：

```powershell
npm ci
npm run example:agent
```

输出完整的 `WaitResult`：`kind` 为 `completed`，`outcome` 为 `{ "kind": "succeeded", "value": "Hello from DreamWeaver" }`，并保留 Run 身份，随后关闭本地应用。数据保存在 `.artifacts/minimal-agent/`；示例使用固定请求键，重复执行复用同一个任务。它是离线 Echo 演示，实际经过 Agent 初始化、HTTP 和 SQLite，不调用模型。

普通应用通过 `createAgentApp` 启动，不需要手动装配协调器、认证、权限或执行节点：

```js
import { createAgentApp } from "@dreamweaver_ai/agent/app";
import config from "./app.config.mjs";

const app = await createAgentApp(config);
try {
  const agent = app.client.agent(config.agent.ref);
  const result = await agent.invoke({ requestKey: "hello-001", input: "你好" });
  console.log(result);
} finally {
  await app.close();
}
```

使用真实模型时，从 [应用模板](templates/agent-app/README.md) 开始，主要维护三个文件：`agent.mjs` 定义行为，`app.config.mjs` 配置模型服务，`main.mjs` 调用并处理结果。模板随安装包提供；[离线示例](examples/agent/minimal.mjs) 用来验证安装，[手动装配示例](examples/agent/manual-runtime.mjs) 展示底层生命周期。

默认持久目录为 `.dreamweaver`，自动创建；监听本机可用端口，内部生成进程级认证凭证，按编译清单精确授权；执行并发为 4/4。Provider 默认 revision 为 `"1"`、仅声明文本能力，工具支持需要显式开启。调用统一使用原有 `AgentClient`：通过 `app.client.agent(ref)` 取得 Agent 句柄，显式传入 `requestKey`，使用 `start` 或 `invoke`。`invoke/wait` 返回完整的完成、阻塞或超时状态，完成结果再区分成功、失败和取消。超时只结束等待；需要查询、取消或恢复时使用 `start` 返回的任务句柄和 `app.client.run(runID)`。完整用法与默认值见模板说明。

公开入口：

| 导入路径 | 用途 |
| --- | --- |
| `@dreamweaver_ai/agent` | 定义 Agent、装配 Agent 节点、提交和等待任务 |
| `@dreamweaver_ai/agent/app` | 本地应用装配、启动和统一关闭，提供原有 AgentClient |
| `@dreamweaver_ai/agent/harness` | 连接协调器、提交和查询、创建执行节点 |
| `@dreamweaver_ai/agent/model` | 模型适配契约与能力 |
| `@dreamweaver_ai/agent/runtime` | 宿主启动协调器、配置认证、检查恢复状态和关闭 |

需要独立部署协调器、执行节点或自定义认证时，使用宿主启动入口：

```ts
import { startCoordinator, StaticAuthentication } from "@dreamweaver_ai/agent/runtime";

const authentication = new StaticAuthentication([
  { token: "replace-with-your-token", grant: {
    principalID: "caller", roles: ["client"],
    operations: ["client.getRun"], definitions: [],
  } },
]);
const coordinator = await startCoordinator({ databasePath: "./harness.sqlite", authentication });
console.log(coordinator.endpoint);
// 在应用退出时，先关闭调用方和执行节点 Session，再关闭协调器。
await coordinator.close();
```

`startCoordinator` 成功返回前会完成持久化恢复和启动校验；失败时清理已创建的服务资源。数据库使用文件路径，父目录需事先创建。默认监听本机回环地址和可用端口，可以显式配置 `host`、`port`、`limits` 等。`inspectRecovery()` 返回恢复检查状态，`close()` 可以重复调用。启动协调器之后仍需注册并启动执行节点；手动装配示例展示了完整流程，并使用 `node.prepare()` 的精确部署清单配置权限。运行时入口只公开宿主装配能力，不提供数据库或 Core 可写句柄。

### 在其他项目中安装 0.1.0

发布到 npm 后，在调用方项目中安装并验证：

```powershell
npm install @dreamweaver_ai/agent@0.1.0
node node_modules/@dreamweaver_ai/agent/examples/agent/minimal.mjs
```

安装后通过上表中的公开入口导入；JavaScript 使用 `.mjs` 或在项目 `package.json` 中设置 `"type": "module"`，TypeScript 使用 `module` 和 `moduleResolution` 为 `NodeNext` 的配置。安装包包含运行代码、类型声明、离线示例及配套 Echo 定义、应用模板；调用方无需构建 SDK 源码。

在 SDK 的 `package` 目录验证并生成安装包：

```powershell
npm run check
New-Item -ItemType Directory -Force .artifacts/releases | Out-Null
npm pack --pack-destination .artifacts/releases
```

`npm pack` 会先清理旧构建并重新生成 JavaScript 和类型声明，产物为 `.artifacts/releases/dreamweaver_ai-agent-0.1.0.tgz`。在使用 Node.js 24 的调用方项目中安装，并运行包内的离线示例验证：

```powershell
npm install "C:/Dev/dreamWeaver/package/.artifacts/releases/dreamweaver_ai-agent-0.1.0.tgz"
node node_modules/@dreamweaver_ai/agent/examples/agent/minimal.mjs
```

可以把 `.tgz` 复制到其他机器或项目的 `vendor/` 目录后安装相应路径。需要跟随本机源码开发时，也可以先在 SDK 目录执行 `npm run build`，再在调用方执行：

```powershell
npm install "C:/Dev/dreamWeaver/package"
```

维护者首次发布时，使用有 `@dreamweaver_ai` scope 发布权限的 npm 账号登录，然后发布已验证的安装包：

```powershell
npm login --registry=https://registry.npmjs.org/
npm publish .artifacts/releases/dreamweaver_ai-agent-0.1.0.tgz --access public --registry=https://registry.npmjs.org/
```

`publishConfig` 固定使用 npm 官方仓库和公开访问。后续发布使用新版本号，并同步更新安装示例。真实模型应用可复制安装包内整个 `templates/agent-app` 目录，再按其中的 README 配置并运行。

## 总体目标

构建一套通过稳定接入契约与 SDK 复用的通用 Agent 运行底座，承接 Agent 的行动请求，管理任务推进、能力执行、Agent 协作、持久记录与基于证据的恢复，并支持经过评估、可回退的版本演进。

Agent 开发者负责业务目标、决策和编排；Harness 提供可复用的执行管理机制。不同模型、编排策略和能力实现通过明确的适配契约接入，具体支持范围随实现与验证逐步建立。

## 面向开发者的目标体验

开发者能够定义并注册 Agent、装配所需能力，由宿主提交任务、查询状态、取得结果和请求取消。运行中的 Agent 能够请求能力、调用其他 Agent，并根据已提交结果继续决策。

Harness 管理执行资格、持久提交、消息重投和恢复交接。Agent 通过继续点或后续 SDK 提供的等价机制表达可恢复编排，能力实现者提供实际操作及其核验机制。

进程中断或网络失联后，系统依据持久记录和外部证据处理原任务：复用确定结果、安全继续未完成动作，或保存原因等待核对。运行进展与完成结果应能够被查询和追踪。

## 责任边界

| 参与方 | 主要责任 |
| --- | --- |
| Agent | 业务目标、规划决策、动作编排、上下文策略和业务完成条件 |
| Harness | 执行推进、动作身份、提交边界、等待与取消、执行资格、消息协作和恢复管理 |
| Capacity | 实际操作、输入输出约束、进度与检查点，以及能力自身支持的幂等或核验机制 |
| 宿主应用 | 装配实现与运行依赖、注入凭证、配置访问策略、启动和管理部署节点 |

上下文检索、摘要和组装可以作为 Capacity 接入，由 Agent 决定何时调用及如何使用结果。模型请求、工具操作和远程 Agent 调用进入受管理的执行路径。

## 五个能力方向

![通用 Harness 五模块架构：Message Layer、Execution Engine、Capacity Host、Self-Evolution、Persistence，以及 Agent 网络和 Core 生命周期内核](doc/v1/assets/harness-architecture.png)

| 模块 | 源码目录 | 总体职责 | 当前状态 |
| --- | --- | --- | --- |
| Message Layer | `harness/src/message/` | 注册、寻址、受控交互、关联与去重 | 已实现公开 RPC、Session、静态认证和私有节点通道 |
| Execution Engine | `harness/src/execution/` | Run/Action 推进、资格、等待、取消和恢复 | 已实现批量 Capacity、跨节点子 Run、等待推进、报告接纳、取消控制及受证据约束的活动 Core 冷恢复 |
| Capacity Host | `harness/src/capacity/` | 能力装配、固定版本、校验授权及执行边界 | 已实现节点装配、纯准备、依赖注入、受管理调用及报告验证 |
| Persistence | `harness/src/persistence/` | 一致提交、持久记录、查询和恢复依据 | 已实现条件提交、资格、等待赢家及取消屏障等持久记录 |
| Self-Evolution | `harness/src/evolution/` | 版本采用、依据记录及回退接缝 | 目录/在线位置区分、默认指针读取及受控采用接缝已按 P4 验收；自动优化未实现 |

源码边界、依赖方向与跨模块权威提交规则统一见 [DESIGN D01](doc/v1/DESIGN.md#D01)。`contract/` 是共同支撑层，已有 Core 是生命周期内核；两者均不计作第六个模块。各模块只按实际交付标注状态。

## 必须守住的语义

- 接管与完成以持久提交为依据。流式输出和进度信息供观察使用。
- 同一次逻辑动作在重投、重试和恢复中保持身份，新的实际执行尝试单独记录。
- 部分执行仍属于未完成；能够核验时继续，外部效果不明且不能安全重试时暂停核对。
- 取消请求与外部效果分别记录，保留迟到事实，不覆盖已提交终态。
- Agent 互调遵守注册、寻址、访问策略和运行预算。首版互通范围为共享协调域。
- 版本演进保留依据与回退路径，在途任务继续使用已固定的版本。

## 当前进展

Harness 正式源码位于 `harness/src/`，测试位于 `harness/test/`，与 `test/v1/` 的协议实验分开。包 `@dreamweaver_ai/agent` 的根入口提供 Agent 定义、节点和调用接口；`/harness` 选择性导出底层契约类型、`HarnessError` 和 `connectHarness`；`/model` 提供模型契约，`/runtime` 提供宿主启动和认证配置，`/app` 组合这些能力供本地应用直接使用。Agent、Harness 和 Core 随同一个包分发。JSON、校验、存储、内部节点协议和 Core 可写句柄保持私有。

可调用 `getInfo`、`submit`、`requestCancel`、`getRun`、`getAction`、`getRunByRequestKey`、`getCommand`、`getVersion`、管理操作及 `createNode`。submit 经节点输入校验后持久接管；节点执行固定版本 Driver 与 Capacity，检查点、报告观察及适用结果可查询。批量等待满足或超时后建立固定输入的新 frame；正常挂起快照可在协调服务重启后恢复。登记版本不会自动成为默认版本。动作分页、历史查询和采用入口的 P4 验证范围见阶段报告。

```ts
import { connectHarness } from "@dreamweaver_ai/agent/harness";

const session = await connectHarness({
  endpoint: "http://127.0.0.1:4317",
  tokenProvider: () => process.env.HARNESS_TOKEN!,
});
const info = await session.getInfo();
// 固定版本须已由节点登记；超时或断连后保留原 requestKey 查询。
const receipt = await session.client.submit({ requestKey: "order-123", agent: { id: "example.agent", version: "1" }, input: "hello", config: {} });
const command = await session.client.getCommand({ requestKey: "order-123" });
// 使用回执中的 Run ID 查询。
const view = await session.client.getRun({ runID: receipt.runID });
await session.close();
```

节点使用 worker Session 装配，函数留在宿主进程：

```ts
const worker = await connectHarness({ endpoint: "http://127.0.0.1:4317", tokenProvider: () => process.env.HARNESS_WORKER_TOKEN! });
const node = worker.createNode({ nodeID: "example-node", concurrency: { runs: 1, actions: 1 } });
node.registerAgent({
  ref: { id: "example.agent", version: "1" },
  validateInput(input) { if (typeof input !== "string") throw new Error("Expected string"); },
  validateOutput(output) { if (typeof output !== "string") throw new Error("Expected string"); },
  advance({ run }) { return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; },
});
await node.start(); // 已登记，可领取校验和初始 frame 的 Driver 工作。
await worker.close(); // 停止本 Session 的节点、释放连接；不取消 Run。
```

Agent、Capacity（必须提供 Binding）和 Policy 只允许在 start 前登记。同节点重复类型/Ref 拒绝；所选 Policy 必须已装配。注册固定当时的函数引用并绑定原实现对象，保留 class 方法的 `this`；Ref 单独复制为快照。相同 Ref 的实现语义一致由部署保证，不传输代码或新增 digest。

需要在节点进程重启后恢复尚未确认的完整 Capacity 报告时，可在 `createNode` 配置 `reportSpool: { directory, maxBytes }`，并在重启后为同一域、worker 主体和 `nodeID` 使用同一持久目录。节点在调用 Capacity 前预留报告的逻辑字节预算；预算不足时等待，不执行 Capacity。完整报告先同步写入节点目录，再发送；收到协调端持久回执后删除。重启恢复使用原 Attempt 和旧来源，仅作为迟到观察提交。目录保存完整报告，应由宿主限制访问；同目录不能同时供多个节点进程使用。

`maxBytes` 是报告和来源的逻辑预算，不是 SQLite 文件、日志或磁盘空间的物理上限。磁盘满或 I/O 故障时节点保留当前进程内的未确认报告并重试，但若报告首次持久写入前进程退出，无法从该目录恢复它；恢复仍受原 Attempt 的协调与执行资格规则约束。大报告的实际传输和运行时内存也受部署资源限制。

SDK 复制所选 Policy 配置后，逐份按 canonical JSON 的 UTF-8 字节数检查 `maxValueBytes`：大于限制返回 LIMIT_EXCEEDED，等于限制允许。bootstrap 将公布限制传入 NodeService；服务端在原登记回执分支之后、新写入之前再次检查，直接调用节点协议也不能绕过。降低该限制后，已接管且仍有效的会话同参重投可回放原回执，新登记使用新限制；认证和独立的 `maxPayloadBytes` 请求体门禁仍适用。这里只补齐节点策略 config 边界，完整数据上限与背压仍归 T20。

协调服务由可信宿主源码入口 `harness/src/bootstrap.ts` 的 `startCoordinator` 装配，参数为 `databasePath`、`authentication`，以及可选 `host`、`port`、`limits`、`node`；默认仅监听 `127.0.0.1` 的随机端口，返回 `endpoint` 和幂等 `close()`。宿主从 Message 私有入口构造 `StaticAuthentication([{token,grant}])`；它和服务启动器均不作为 SDK 包名导出。

`grant` 显式配置 `principalID`、`roles`、`operations`、`definitions`。定义项为 `{kind,id,versions?}`，省略 versions 或 `"*"` 允许该定义的所有版本，id=`"*"` 显式允许同类型所有定义。admin 另需 `managedPrincipalIDs` 列表或 `"*"`；域级版本读取需独立查询操作/定义权限，采用还需 `domainVersion:true`。worker 另需 `nodeIDs`（列表或 `"*"`）、`nodeOperations`（register/renew/claim/report/unregister）及所有登记定义权限，Policy 使用 kind=`"policy"`。worker 不取得业务主体权限；原主体的操作/固定定义权限独立复查。`authentication.replace(entries)` 原子替换配置，请求和长扫描重新检查当前授权。跨机器部署按 DESIGN D12 使用 TLS 终止或受控隧道。

私有 `node` 部署选项默认 sessionTTLms=15000、assignmentTTLms=2000、heartbeatMs=1000、pollMs=50，可注入 `clock.now()` 便于确定性验证。期限为正安全整数，heartbeat 必须短于会话有效期。总准备期限由创建轮次的用例首次固定，纯分配不超过它，重启、改派及重投均不延长。节点离线保留定义目录和历史会话；当前在线位置与“曾登记”分别查询。纯校验短分配与业务资格相互独立；当前 Run 业务租约的时长暂由同一 assignmentTTLms 配置提供，均不使用 Core token。

`startCoordinator` 先纯校验配置，再以 `deferAuthority` 打开/迁移存储；监听 ready 后才单次认领 coordinatorEpoch 并返回。激活前 RPC 门禁拒绝服务，配置或监听失败不抢占代次。默认直接 `new SQLiteStore(...)` 仍立即认领，保留 P0 语义；普通 Session 不打开协调存储。

RPC 校验后、二次认证前检查协调权威，握手和只读结果返回前再检查；旧 endpoint 返回 EXECUTION_FENCED/rejected，不限制内部 observer 读取。变更响应保持真实提交结果或不确定性，不用事后检查把已提交变更改报拒绝。迁移可能已写库，激活确认丢失也可能已增加代次；不能把所有启动失败解释为无写入或回退代次，升级须先停止旧 binary。

Session 固定首次域/主体；同主体凭证可刷新，换主体或域返回 SESSION_MISMATCH。每次调用固定 signal/timeout 快照，监听添加与移除使用同一 signal，复用 options 不遗留监听。关闭停止本 Session 的节点，清理心跳、轮询、等待和连接；不提交 Run 取消。drain/interrupt 状态机的 P4 验证范围见阶段报告。

在本目录独立安装和验收（Node.js 24）：

```powershell
npm ci --workspaces=false
npm run check
```

`check` 执行构建、正式实现与独立消费者类型检查、模块边界、真实 HTTP/节点/持久查询、Persistence 和 Core 回归。构建输出在 `dist/`；消费者只从包名入口导入。本轮方法绑定与策略配置限制的证据见 [T04 复审修复记录](doc/v1/reports/t04-review-fixes-2026-10-27.md)；[T04 原验收](doc/v1/reports/t04-2026-10-27.md)、[T03 复审修复记录](doc/v1/reports/t03-review-fixes-2026-10-26.md)及更早报告保留当时成绩。

持久基础按语义请求核对提交身份，正常批次的 JSON 在写锁前编码；新协调者取得持久代次后隔离旧写入，只读观察连接不接管协调权。unknown 写入会冻结该连接，未结束事务也不能读作权威回执；Core 交接未知时隔离句柄并按原操作身份核对证据。submit 的 pending 准备可在协调服务重启后恢复，已完成 Run 的回执和结果可在重启后查询；活动 Core 冷恢复与 Run/Action 资格的适用条件见 [T16 结项](doc/v1/reports/t16-close-2026-10-29.md)。

边界检查位于 [architecture.test.ts](harness/test/architecture.test.ts)，以源码依赖及非法依赖负对照检查 D01；模块私有入口不经公共 facade 互引。`bootstrap.ts` 把真实查询处理器注入 Message，Message 不反向导入 Engine。

已完成 [v1 协议参考验证](test/v1/README.md)，覆盖显式继续点、动作级恢复、消息去重、取消与版本采用等场景。2026-10-24 完成 Windows 与远端 Linux 的跨机调用、调用链路断连重连、协调进程重启和执行进程效果后崩溃恢复验收，详见[双机验收记录](test/v1/reports/dual-host-2026-10-24.md)。

上述协议实验与双机成绩是历史证据，不用于替代正式实现的验收。公共 SDK 的本地接入见 [T21 示例](examples/t21/README.md)，正式进程故障见 [T22 报告](doc/v1/reports/t22-2026-11-05.md)，正式网络与双机见 [T23 报告](doc/v1/reports/t23-2026-11-05.md)；T24 已补齐 [运维交付与有限实测](doc/v1/reports/t24-2026-11-05.md)。连续同库重启与可能回退的备份恢复保证不同：后者只支持带宿主门禁的离线核对，不自动调度；新域重置不撤销旧效果。真实模型驱动的 Agent 接入及 Self-Evolution 的自动优化与评估机制仍需后续实施和验证。

已验证的恢复保证依赖具体能力和故障条件。当前参考部署使用单实例协调服务，尚无协调端无停机高可用、任意工具外部效果恰好一次或自动回滚的保证。

## 文档与目录

Agent 开发层首版已实现，通过 `@dreamweaver_ai/agent` 提供定义、节点装配和独立调用接口。普通任务使用有界模型—工具循环，复杂需求可替换编排并组合上下文、记忆等能力；运行身份、授权、取消和恢复复用 Harness。核心验证与真实模型试用结果见 [交付记录](doc/agent/VERIFICATION.md)，运行方式见 [Agent 示例](examples/agent/README.md)。

- [agent/](agent/README.md)：Agent 定义、可恢复编排与客户端调用体验。
- [capacities/](capacities/README.md)：模型、上下文、记忆、工具、验证和感知的具体能力实现。
- [Lab/](Lab/README.md)：实验对比、评测和候选优化；通过受控版本采用接入底座。
- [doc/agent/](doc/agent/README.md)：Agent 开发层规格、契约、设计、任务与交付记录。

确定后的 v1 文档统一放在 `package/doc/v1/`，分别说明开发规格、对外接口契约、内部技术设计与实施验收任务。本文保留项目总目标和入口；详细协议与测试证据在对应文档中维护。

- [SPEC.md：首版开发规格](doc/v1/SPEC.md)——已确认的需求基线，运行质量优先，具体能力与策略留待后续实验。
- [CONTRACT.md：开发接入契约](doc/v1/CONTRACT.md)——待审阅草案，定义候选公开接口、类型、错误和调用语义。
- [DESIGN.md：内部技术设计](doc/v1/DESIGN.md)——待审阅草案，说明五模块协作、持久提交、执行资格、恢复和部署方式。
- [TASKS.md：实施任务与验收](doc/v1/TASKS.md)——待审阅草案，按可运行增量安排实施，关联验收场景和证据要求。
- [ACCEPTANCE.md：正式证据索引](doc/v1/ACCEPTANCE.md)——V01–V40 必要分支、当前实现及历史证据适用性。
- [OPERATIONS.md：运维流程](doc/v1/OPERATIONS.md)——单协调服务、升级、备份、隔离恢复、域重置和诊断。

```text
package/
├── README.md       # 项目总目标、能力边界和入口
├── core/           # 已有四态生命周期内核
├── harness/
│   ├── src/
│   │   ├── index.ts       # 唯一公共 facade
│   │   ├── contract/     # 已实现：共同类型、JSON、校验、错误
│   │   ├── bootstrap.ts  # 私有宿主装配与公开连接接缝
│   │   ├── message/      # HTTP 连接、RPC、静态认证
│   │   ├── execution/    # submit、初始 frame、complete 和持久查询
│   │   ├── capacity/     # 节点装配、登记、校验及 Driver 工作通道
│   │   ├── persistence/  # 已实现：P0 SQLite 基础
│   │   └── evolution/    # 持久默认指针读取与受控采用
│   └── test/             # 正式测试与独立消费者
├── agent/          # 定义、可恢复编排、调用便捷层
├── capacities/     # 模型适配及上下文、记忆示例
├── Lab/            # 公开事实导出；实验、评测与优化接缝
├── examples/       # SDK 使用与宿主装配示例
├── package.json    # 本目录独立构建与验收入口
├── doc/
│   ├── v1/         # 已有 Harness 文档
│   └── agent/      # Agent 规格、契约、设计与交付记录
└── test/v1/        # 协议参考实现、测试与验收记录
```

T05 的私有宿主配置 `preparation` 可设置 `prepareTimeoutMs`、`retryAfterMs` 和 `pollMs`；`maxRunLimits` 可限定新接管的运行预算。pending 请求在接管时合并当时的默认预算，已接管 Run 的预算固定。等待中止只结束该次调用；已登记后认证失效或协调权转移仍可能继续接管，使用有效接入按原键核对。请求体始终受当前 `maxPayloadBytes` 门禁约束；降低上限后原请求超过新上限时，可用较小的 `getCommand` 和 `getRunByRequestKey` 找回结果。详见 [T05 复审修复记录](doc/v1/reports/t05-review-fixes-2026-10-27.md)；[原验收记录](doc/v1/reports/t05-2026-10-27.md)保留当时的结论。
