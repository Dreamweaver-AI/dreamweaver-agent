# Harness v1：执行协议参考验证

这是独立的协议实验：通信、执行、能力、持久化及版本采用使用同一组契约协作。全部新增实现位于本目录；通过源码相对导入复用 `package/core`，不修改原 Core 或现有业务入口。

**验证状态：** 已执行类型检查、自动化协议测试、本机独立进程 HTTP 通信和真实进程强制终止测试。2026-10-24 已完成 Windows 调用方与远端 Linux 执行节点的双环境验收：跨机调用、调用链路断连重连、协调进程强制重启、效果已发生后的执行进程强制终止与恢复均通过。详见[双机验收记录](reports/dual-host-2026-10-24.md)及[机器报告](reports/dual-host-2026-10-24.json)。

本次结果：本目录 **70 项测试通过**，原 Core **76 项测试通过**，TypeScript 检查通过。它们验证上述场景，不构成任意工具或任意故障组合的正确性证明。

## 运行

需要 Node 24 和仓库已有开发依赖。所有命令从仓库根目录执行，不需要新增根脚本或依赖。

```powershell
node node_modules/typescript/bin/tsc --project package/test/v1/tsconfig.json --noEmit
node --import tsx --test package/test/v1/test/*.test.ts
```

先启动协调服务。密钥使用自己的测试值，不提交到仓库：

```powershell
$env:HARNESS_TOKEN = 'your-test-domain-secret'
node --import tsx package/test/v1/scripts/coordinator.ts
```

另一终端运行本机示例，同一个节点装配调用方和接收方 Agent：

```powershell
$env:HARNESS_TOKEN = 'your-test-domain-secret'
node --import tsx package/test/v1/scripts/worker.ts --node local --role all --submit --request-key demo-1 --exit-on-result
```

输出包括 `worker-ready`、`submitted` 和最终 `result`。相同请求键及相同输入找到原 Run，不会新建任务。更换示例输入时也要使用新的请求键。

默认数据位置为本目录下 `.runtime/coordinator.sqlite`；可通过 `--db` 修改。协调端独占 SQLite，Worker 只访问 HTTP RPC。

## 双主机运行与故障验收

两台机器均准备同一份源码及开发依赖，Node 版本均为 24；源码和数据库不需要通过网络文件系统共享。

主机 A 启动协调服务，显式监听可访问地址：

```powershell
$env:HARNESS_TOKEN = 'your-test-domain-secret'
node --import tsx package/test/v1/scripts/coordinator.ts --host 0.0.0.0 --port 4317 --db package/test/v1/.runtime/two-host.sqlite
```

主机 A 的另一个终端启动调用方，将 `HOST_A` 替换为协调端地址：

```powershell
$env:HARNESS_TOKEN = 'your-test-domain-secret'
node --import tsx package/test/v1/scripts/worker.ts --node host-a --role caller --url http://HOST_A:4317 --submit --request-key two-host-1 --exit-on-result
```

主机 B 启动仅装配接收方 Agent 的节点：

```powershell
$env:HARNESS_TOKEN = 'your-test-domain-secret'
node --import tsx package/test/v1/scripts/worker.ts --node host-b --role echo --url http://HOST_A:4317
```

调用方只装配 `demo@1`，接收方只装配 `echo@1`，所以任务不能在调用方本地完成。验收应记录两台机器的节点启动日志及调用方最终结果。

故障验收顺序：

1. 先运行协调端和调用方，暂不启动 B；调用已经接管，但等待接收方。
2. 记录提交的 Run ID，强制停止协调端，使用同一数据库和端口重新启动；调用方输出连接错误并在重新连通后继续。
3. 在示例默认 120 秒等待期限内启动 B，确认原 Run 得到结果。
4. 重复启动相同调用方命令，保持节点名、输入和请求键一致；确认返回原 Run ID。
5. 若需要阻断网络，在受控测试网络上断开 B 与协调端，再恢复连接；检查没有生成第二个远程 Run。切勿将超时当作外部请求未执行的证据。

这是一套可部署到双主机的手动验收步骤。本机自动化测试覆盖 TCP 断连、协调端重启、丢失响应及重投；下述独立控制脚本用于实际跨机验收并保存环境、身份、故障和结果记录。

### 自动化双机验收

`scripts/verify-two-host.py` 需要本机 Python、Paramiko、Node 24 及仓库开发依赖；远端需要 Linux x64、Python 3 和 tar。SSH 主机公钥必须已在 `--known-hosts` 文件中核验并保存。脚本使用 SSH 字节流传文件，不要求远端启用 SFTP。

本次从 Windows 系统变量取得 SSH 密码，只传给控制进程，不输出或写入文件：

```powershell
$env:HARNESS_TASK_SSH_PASSWORD = [Environment]::GetEnvironmentVariable('SuanJiaYunPassword', 'Machine')
try {
    python package/test/v1/scripts/verify-two-host.py --host HOST --port PORT --user root --remote-parent '~/sj-tmp' --known-hosts package/test/v1/.runtime/dual-host/known_hosts
} finally {
    Remove-Item Env:HARNESS_TASK_SSH_PASSWORD -ErrorAction SilentlyContinue
}
```

脚本编译本地源码，在指定远端父目录下新建独占子目录，上传编译产物和经 SHA256 校验的便携 Node 24；不修改远端全局安装。协调端只监听远端回环地址，Windows 调用方经 SSH 转发访问。四个场景结束后核对独立效果回执和权威记录，停止本次启动的进程，保留远端数据库、日志和本机 `.runtime/dual-host/<时间标识>/summary.json`。

断连场景关闭调用方的转发监听和已有数据通道，再恢复同一端口；SSH 控制连接保持可用。它验证真实跨机调用路径失联后的恢复，不等于断开远端整个物理网络。协调进程终止场景发生在任务持久接管后、接收方开始工作前；执行进程终止场景发生在效果已提交、Harness 尚未记录结果时。

### 主机身份与确定性故障探针

`scripts/two-host-worker.ts` 只装配 `probe.echo@1` 和 `probe.effect@1`。正常输入返回执行主机的 hostname、platform、pid、Run ID 及输入，用于核对任务确实在目标主机执行。

输入 `{mode: "effect", payload: ...}` 会执行一个具备幂等回执的示例效果。回执和效果计数保存在探针独立的 `effects.sqlite`，不依赖 Harness 的数据库；JSONL 是可重建的观察日志。

```powershell
node --import tsx package/test/v1/scripts/two-host-worker.ts --node remote-probe --url http://127.0.0.1:4317 --data-dir package/test/v1/.runtime/probe-data --gate-file package/test/v1/.runtime/probe-data/hold
```

提前创建 `--gate-file` 指定文件，探针会在效果已持久化、Harness 尚未提交结果时暂停。出现同路径加 `.waiting` 的标记后，可以明确注入断连、Worker 终止或协调端重启；删除门控文件后继续。恢复必须仍然使用原 Action ID，独立效果计数应保持一次。

编译后只需 Node 24 标准库，可不部署仓库的开发依赖：

```powershell
node node_modules/typescript/bin/tsc --project package/test/v1/tsconfig.json --noEmit false --rootDir package --outDir package/test/v1/.runtime/dual-host/build
```

构建目录中入口为 `test/v1/scripts/coordinator.js` 和 `test/v1/scripts/two-host-worker.js`，应一起部署 `core/src`、`test/v1/src` 及入口依赖的示例能力。协调端监听回环地址时，可以用 SSH 端口转发供另一台机器调用，避免额外开放服务端口。

## 模块与契约

| 模块 | 参考实现 | 责任 |
| --- | --- | --- |
| Message Layer | `network.ts`、协调端 outbox/inbox | 注册、寻址、可靠投递和去重 |
| Execution Engine | `engine.ts`、`coordinator.ts` | 接管、调度、等待、取消、恢复和所有权 |
| Capacity Host | `capacity-host.ts` | 版本解析、改写后的校验与授权、能力执行边界 |
| Persistence | `persistence.ts` | SQLite 原子条件提交与持久记录 |
| Self-Evolution 接缝 | `adopt/resolveVersion` | 保存验证依据、切换默认版本、回退 |

协调服务是上述职责的部署组合。运行记录采用带事务的结构化存储；资料、图或向量存储可以作为能力接入，不改变执行协议。

| 对象 | 身份和语义 |
| --- | --- |
| Run | 一次 Agent 任务；成功、失败、取消都以 Core `completed + outcome` 终结 |
| Action | Run 中一个逻辑调用；`runID + request.key` 决定稳定身份，重试保持不变 |
| Attempt | 一次实际执行；接管时获得新身份、租约和所有权代次 |
| Continuation | Agent 固定版本、恢复入口、可序列化状态和等待条件 |
| Core operation | 单次生命周期交接的身份，与 Action、Attempt 分开 |

能力和 Agent 使用明确的 `{id, version}`；内部使用无歧义的元组编码作为索引。修改最终输入或目标版本不能复用已有动作键。

### Agent 与能力

`AgentDriver.advance(run, facts, timedOut)` 返回 `dispatch` 或 `complete`。`dispatch` 携带下一继续点、一批动作及等待条件；未指定 `waitFor` 时等待本批全部动作。也可以用既有 Action ID 再次等待，恢复不会重建这些动作。

Driver 负责编排，实际 I/O 以 Action 接入。默认示例 `sequenceAgent` 管理派发与结果消费；自定义编排用普通 TypeScript 实现自己的继续点。没有保存任意 JS 调用栈，也没有隐式重放任意业务代码。

`Capacity.execute(input, context)` 接收稳定 Action ID、本次 Attempt ID、取消信号和检查点。可选 `reconcile` 返回：已完成并提供输出、能够安全重试，或仍然无法判断。

- `reportProgress` 仅供观察，不写恢复记录。
- `saveCheckpoint` 等持久化确认后返回；检查点不自动证明外部效果已发生。
- `KnownCapacityFailure` 表达执行方明确返回的失败，不自动触发重试。
- 一般异常、缺失固定版本或不明外部结果暂停核对。
- 已返回的 JSON 输出若不符合输出 schema，保存实际观察并结算为输出校验失败；非 JSON 输出无法按此契约保存，会暂停。

请求改写 Hook 先完成，再固定输入并校验、授权。实际执行节点再次校验和授权同一份固定请求，不重新执行改写 Hook。凭证和运行依赖在节点装配，不序列化进入继续点。

### 正常执行的提交边界

```mermaid
sequenceDiagram
    participant A as Agent Driver
    participant E as Execution Engine
    participant P as Persistence
    participant H as Capacity Host
    E->>A: 继续点与已提交事实
    A-->>E: 下一批动作与新继续点
    E->>P: 原子提交继续点、等待、Action、outbox
    E->>P: 认领 Attempt，记录执行意图
    E->>H: 固定版本与最终输入
    H-->>E: 输出或核对需求
    E->>P: 原子提交结果与通知 outbox
    E->>P: 持久投递、消费结果并推进继续点
```

SQLite 事务使用条件核验和完整提交。回调内不运行外部业务操作；普通完成回调中的写入不会自动加入数据库事务。事务开始前失败、结果已提交但响应丢失、未知外部效果是不同情况。

### 所有权与恢复

Run 推进和 Action 尝试有独立租约；Core token 只用于 Run 生命周期。等待中的 Run 可以挂起并释放执行槽，Action 仍可以合法执行。租约时间由协调端判断，不依赖 Worker 时钟同步；每次接管增加代次，每次实际提交检查当前代次和租约。

失联节点停止认领工作。若授权或恢复查询期间丢失租约，派发前的取消检查阻止新的执行；已经在途的外部请求仍可能产生效果。旧资格提交的输出进入迟到事实审计，不覆盖权威结果。

| 持久证据 | 恢复方式 |
| --- | --- |
| 接管后尚未派发 | 认领后执行 |
| 已有确定结果 | 复用结果、补送通知 |
| 执行方真正支持幂等键 | 沿用原 Action ID 查询或重试 |
| 可以可靠核验资源 | 根据实际状态和旧执行者停止证据继续 |
| 无法确认 | 保持待核对，禁止盲目重试 |

`resolveAction` 和 `retryRun` 需要带修订号与依据，写审计。人工允许重试时，操作者必须确认不会有旧请求迟到生效，或确认提供方有可靠幂等机制；填写说明本身不会制造这一保证。

实验恢复适配器严格校验五字段活动快照，调用原 Core 的 `suspendSnapshot` 和交接确认函数，先持久保存操作身份再确认。未知结果只能查询原操作；接管新代次后，旧未提交操作被持久隔离，不能再迟到提交。

```mermaid
flowchart LR
    A[取得新恢复所有权] --> B[核对旧交接与权威快照]
    B --> C[受限适配器计算挂起候选]
    C --> D[条件提交挂起与交接回执]
    D --> E[原 restoreRunCore]
    E --> F[条件满足后 resume]
```

该适配器没有经过原 RunCore 的内存句柄控制，因此自己维护串行、待决身份与查询规则。它仅用于实验恢复路径，不向普通 Agent 开放。原 `restoreRunCore` 仍然拒绝活动快照。

### Agent 互调和消息

Worker 通过共享权威服务发现和处理注册 Agent，使用同一网络接口，不直接打开数据库。`Invoke` 关联发送方 Action，原子去重并创建唯一接收方 Run；接收方终态和结果消息共同提交。

`Accepted` 只表示接管。`Result` 可以提前、重复和乱序到达，持久信箱保存事实。等待的结果与超时通过同一事务竞争；一个等待身份只能有一个胜者。`Query` 通过权威 `getAction/getRun` 查询完成，不会创建新调用。

父 Run 取消后，取消消息仍由 outbox 投递。先取消、后到达的 Invoke 被持久撤销标记阻止。接收方已经完成或外部效果已发生时，保留事实，不宣称撤销成功。

同一个 Agent ID 再次出现会产生新的 Run，不等于等待已有 Run。挂起等待释放编排槽；默认最大调用深度为 16，根任务总动作数为 256，均可配置。预算在权威事务中扣减；超限暂停并保留拒绝原因审计。

### 版本采用

`adopt(kind, ref, evidence)` 保存验证依据并切换版本指针；再次指向旧版本即回退。新任务显式调用 `resolveVersion` 选用该默认版本。已接管的 Run、Action、继续点均保持固定版本；没有可用节点或旧能力实现时等待或暂停，不能静默改用最新版。

这只验证采用协议；测试摘要是确定性截断示例，不代表真实 LLM 摘要质量，也没有实现自动训练、评估器或进化优化器。

## 验证覆盖

| 测试文件 | 实际覆盖 |
| --- | --- |
| `capacity.test.ts` | 最终输入重新授权、版本身份、能力 schema、资源与文件恢复检查 |
| `recovery.test.ts` | 原 Core 边界、严格快照校验、未知交接查询、原操作重建 |
| `coordinator-recovery.test.ts` | 活动接管、旧写隔离、事务回滚、并发激活和取消交接 |
| `engine-integration.test.ts` | 真实运行闭环、上下文复用、迟到效果、失联派发边界 |
| `protocol.test.ts` | 请求去重、提前事实、等待竞争、取消乱序、根预算与版本采用 |
| `network.test.ts` | HTTP 认证、节点身份、TCP 重连、重投、响应丢失与独立提供方 |
| `network-boundary.test.ts` | RPC 旧资格隔离、迟到取消、版本身份及取消遗留动作核对 |
| `process-crash.test.ts` | 实际强制终止 Worker 和协调端，恢复时检查外部效果 |
| `cli.test.ts` | 实际启动协调端、调用方、接收方三个独立进程，验证交付的启动脚本 |
| `two-host-worker.test.ts` | 便携探针的身份回传、效果提交后门控、独立回执重建和幂等核对 |
| `two-host-caller.test.ts` | 验收调用方的报告、请求重放与去重检查；此本机用例本身不作为跨机证明 |

文件编辑故障点位于第一个文件 rename 之后、检查点保存之前。第二进程先确认原进程已经退出，再检查资源标记及实际内容；独立文件日志验证三份文件各改写一次。

外部效果测试使用另一份 SQLite 数据库及独立 HTTP 服务计数。效果发生但本地结果尚未提交时杀死 Worker：幂等能力查询既有回执，不透明能力暂停，均不产生第二个效果。协调端强制终止后从同一数据库恢复已接管动作与继续点。

## 明确的限制

- 参考协调服务为单实例，重启可恢复；没有协调服务无停机高可用或吞吐量结论。
- 幂等、核对和资源恢复依赖具体 Capacity；不承诺任意工具自动续跑、自动回滚或外部效果恰好一次。
- 文件编辑器用于独占测试工作区；不是任意多写入者文件系统事务。进程终止测试也不是断电持久性测试。
- HTTP 入口是受控测试网络用的通信域，未实现 TLS、凭证代理、沙箱或多租户资源隔离。域密钥拥有受信任的管理权限。
- 可用 `--worker-config` 提供节点名到独立密钥的 JSON 映射：节点身份绑定 owner 字段，普通节点不能采用版本或批准核对；这不等于完整业务授权系统。
- 日志、标识和审计可供定位问题，尚未接入 OpenTelemetry 或每 Token 指标。
- 本轮只有一个共享协调域，不实现 P2P 一致性、独立协调域互联或任意既有 Run 的阻塞等待。
