# Agent SDK 示例

在 `package` 目录使用 Node 24。所有模型、工具、上下文和记忆 I/O 都由 Harness Action 执行；调用端只需 Agent Ref、Harness 地址和凭证。

## 最小完整示例

首次接入可运行 `npm run example:agent`。它构建包并执行 [minimal.mjs](minimal.mjs)，由 `/app` 的 `createAgentApp` 和 `app.close` 管理生命周期，调用统一使用 `app.client.agent(ref).invoke({ requestKey, input })` 并输出完整 `WaitResult`，不需要模型账号。离线 [Echo 定义](echo-agent.mjs) 只用于验证安装；再次运行复用同一个持久任务。

真实应用建议复制 [三文件模板](../../templates/agent-app/README.md)，分别维护 Agent 定义、模型配置和调用入口。原先需要手动配置权限和 Session 的完整示例保留为 [manual-runtime.mjs](manual-runtime.mjs)，供独立部署时参考。安装方式见 [根目录快速开始](../../README.md#本地快速开始)。

## 项目文档问答

`docs.ts` 定义 `example.docs@1`，使用检索和按行读取两个只读工具回答项目文档问题。读取范围固定为 `package/doc/agent` 的 Markdown 文件，拒绝目录外路径；每份文档最多 128 KiB，每次读取最多 60 行、16 KiB。工具结果包含行号和文件摘要，已提交读取结果沿 Harness 事实恢复。文档内容可以更新，摘要记录本次实际读取的版本；不承诺多个读取动作之间的文件快照。

执行节点使用既有 `DeepSeek_API_KEY`，调用端无需模型凭证。启动会监听本机 4322 端口，沿用本目录的演示 Harness token；正式部署应替换凭证映射。

```powershell
npm.cmd run typecheck
node --import tsx examples/agent/docs-worker.ts
```

另一个终端，同样位于 `package`：

```powershell
$env:AGENT_REQUEST_KEY = 'docs-unknown-model-zh-1'
node examples/agent/caller.mjs http://127.0.0.1:4322 example.docs 1 .artifacts/agent-docs/question-zh.json "模型请求已经发出但结果不明时默认怎么办？管理员通过 allow_model_retry 再试有哪些条件？请引用文件和行号。"
```

这会调用真实 DeepSeek 服务并发送本次问题及工具返回的文档片段。每个任务最多 3 次模型请求，每次输出上限 1024 token，每轮最多 2 个工具；Harness 同时限制 8 个动作、8 个 frame、每 Action 最多 1 次 execute。未开启人工风险重试白名单，结果不明时暂停。回答中的来源由模型生成，应与工具返回的行号核对，不将模型自报引用当作独立验证。

协调库、reportSpool、部署清单及请求身份保留在 `.artifacts/agent-docs/`，该目录已被 Git 忽略。再次执行同一调用命令会查询身份文件中的原任务；新问题使用新的身份文件和 requestKey。Ctrl+C 关闭执行节点会保留运行数据。业务调用端继续复用 `caller.mjs`，诊断和导出复用 `manage.ts`，无需安装记忆或检索服务。

## 先运行本地协议替身

```powershell
npm.cmd ci
npm.cmd run typecheck
$env:AGENT_FIXTURE = '1'
node --import tsx examples/agent/worker.ts
```

另一个终端（同样位于 package）：

```powershell
node examples/agent/caller.mjs http://127.0.0.1:4321 example.assistant 1 .agent-example/request.json "Use echo to repeat hello."
```

`worker.ts` 是本机可信部署演示：只监听本地地址，使用公开写明的演示 Harness token，不用于网络部署。生产宿主替换 `deployment.ts` 中的 token/主体映射并配置服务地址。结束时对 worker 按 Ctrl+C，沿 Harness drain/close 关闭。

`AGENT_FIXTURE=1` 明确使用 HTTP 协议替身，不能记录为真实模型。该调用展示配置 Provider → defineTool/defineAgent → registerAgent/prepare/start → 独立调用。`caller.mjs` 不导入 worker、策略或 Provider SDK。返回值保留 completed 的 succeeded/failed/cancelled、blocked 和 timeout。

调用前把 requestKey/input 写入身份文件；拿到 runID 后更新文件。重复执行上述命令查询原任务，不创建新任务。开始新业务任务时使用新的身份文件，并设置新的 `AGENT_REQUEST_KEY`。同键修改 input 会被 Harness 拒绝。提交响应不明时按原键查询 command/Run；pending 不再次创建任务。等待错误保留身份，不自动重新提交或取消。

## 精确白名单交接

`node.prepare()` 不解析 API Key，不访问网络，不创建能力依赖，返回冻结编译结果的副本。`worker.ts` 将其保存为 `.agent-example/deployment.json`：

1. `workerDefinitions` 转成 worker 可登记的精确 kind/id/version。
2. 各 Agent 的 `businessDefinitions` 合并成业务主体提交及查询白名单；委派目标的内部清单也必须合并。本例都在同一节点，合并所有 Agent 清单。
3. 管理员单独获得管理操作和 managedPrincipalIDs；清单本身不授予权限。
4. `modelRetryTargets` 只是候选清单。演示宿主仅在启动时显式设置 `ALLOW_MODEL_RISK_RETRY=1` 才交给协调端；默认空。启动后改环境变量不会改变现有协调端。

`registerPolicy` 登记宿主代码，`node.policies` 选择版本/config。SDK 选择并固定强制策略。只有发起节点选择了它，admission 才具有 owner/config 检查保证；目标节点另在 execution/reconciliation 检查。普通 Harness Driver 不会自动获得目标节点的 admission 策略。

同 Agent Ref 的 manifest 必须在所有节点一致。修改 instructions、参数、能力、owner/grant 或所选策略时创建新 Agent 版本；保留旧 Agent、执行 Ref 和策略，直至旧 Run 与关联核对全部结束。初始化 Action 占 1 个动作和相应 frame，不能从预算中忽略。

## 真实模型

通用 worker 支持 `MODEL_PROTOCOL=openai-responses|anthropic-messages`、`MODEL_NAME`、`MODEL_ACCOUNT_ID`，凭证分别从 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 解析。先移除 `AGENT_FIXTURE` 才会调用真实服务。示例以环境配置选择模型，不把型号写入 SDK。

本轮授权的 DeepSeek 验收入口单独明确限定：

```powershell
# DeepSeek_API_KEY 已在环境中；不要把值写到命令、文件或聊天。
$env:RUN_REAL_AGENT = 'yes'
node --import tsx examples/agent/real.ts
```

该入口每次运行会产生新的验收任务，因此**不要用重复运行来重试不明请求**。使用 `deepseek-flash`、Responses 和 Messages 两种显式协议，总计最多 4 次模型 execute、每协议最多 2 次、每次输出请求上限 256 token、每协议 1 次 echo。SDK 重试关闭，不启用任何人工重试白名单。结果保存在 [real-service.json](../../doc/agent/real-service.json)，不保存凭证。真实调用结束后只保留验收 JSON，临时协调库删除；正式业务请使用 worker 的持久目录。模型费用不宣称有账单硬上限。

## 恢复与人工风险批准

替身的输入 `unknown-fixture` 首次会丢失模型响应；`unknown-after-tool` 在工具已完成后的下一次模型请求丢失响应。使用新请求键/身份文件演示。普通等待返回直接 Action 的 blocked，不自动再次计费。

```powershell
# 先从 blocked.actionIDs 得到原模型 Action ID。
node --import tsx examples/agent/manage.ts http://127.0.0.1:4321 recheck ACTION_ID review-1 "已核对供应商，无法确定结果"
```

等待该 recheck-only 完成。`allow_retry` 仍要求 retryable 安全证明，管理员文字不能替代。仅在明确接受重复计费、迟到完成及输出不同的风险，且宿主预先配置精确模型白名单时：

```powershell
$env:ACCEPT_DUPLICATE_CHARGES = 'yes'
node --import tsx examples/agent/manage.ts http://127.0.0.1:4321 accept-model-risk ACTION_ID risk-1 "核对记录与本次接受风险的原因"
```

命令固定原 actionID、revision、requestKey 和 evidence；一次批准最多派发一次。旧协调端拒绝未知分支，示例不降级成安全重试或 submit。再次不明需要新的核对和批准。取消和执行预算仍有效。正式系统应在发出管理命令前保存其完整请求，使用同一完整请求核对/重放；CLI 每次读取当前 revision，不用重跑 CLI 代替原管理命令重放。

## 组合与委派

`strategies.ts` 的 `remember` 完全替换默认循环：持久记忆 read → 模型 → append → complete。SQLite 是独立 `memory.sqlite`，写入以可信 scope + actionID 幂等；`all` 读取最近 16 条，`latest` 只读取最新 1 条，绑定与 Agent 版本不同，共享同 owner 的显式 grant。

```powershell
$env:AGENT_REQUEST_KEY = 'memory-task-1'
node examples/agent/caller.mjs http://127.0.0.1:4321 example.remember all .agent-example/memory1.json "Remember blue."
$env:AGENT_REQUEST_KEY = 'memory-task-2'
node examples/agent/caller.mjs http://127.0.0.1:4321 example.remember latest .agent-example/memory2.json "What was remembered?"
$env:AGENT_REQUEST_KEY = 'parent-task-1'
node examples/agent/caller.mjs http://127.0.0.1:4321 example.parent 1 .agent-example/parent.json "Use echo to repeat hello."
```

`messageContext('all'|'recent')` 分别保留全部消息/最近完整用户轮次，不拆开工具配对；丢失必需 provider 块时拒绝。`contextPreview` 展示无模型的显式能力编排。K4 在同一可运行组合中比较 3 条与 1 条消息、两种记忆配置、节点重建、另进程读取存储及读取事实提交后外部存储变化；原 Fact 不被最新数据替换：

```powershell
node --import tsx --test --test-name-pattern=K4 agent/test/core.test.ts
```

父策略只传递字符串任务，不传递凭证、全部记忆或权限；子 Run 默认独立作用域。父 wait 只检查自己和直接等待动作，子 Run 的 blocked 不会自动投影到父 Action。父 timeout 不能证明子树无阻塞：

```powershell
node --import tsx examples/agent/manage.ts http://127.0.0.1:4321 children PARENT_RUN_ID
node --import tsx examples/agent/manage.ts http://127.0.0.1:4321 cancel PARENT_RUN_ID cancel-parent-1 "Stop task tree"
node --import tsx examples/agent/manage.ts http://127.0.0.1:4321 export .agent-example/facts.json RUN_ID task-set-v1
```

children 沿每个 `remoteRunID` 查询直接子 Run；更深的子树继续对该 ID 操作，首版不递归扫描全部子树。取消受理不是外部副作用撤销。

记忆示例支持固定 revision + digest 的域内读取，缺失/损坏不返回空值冒充原事实；不提供通用 ContentReference URL 解析服务。使用独立引用的策略须自行验证 C06 的 scope/revision/bytes/digest，保留数据至相关 Run 结束且核对完成。没有自动迁移、跨库事务或引用 GC。

事实导出只用 getRun/listActions/getHistory；完整模型结果/usage 和所有 Action 历史保留，未知费用为 null。支持范围及验证结论见 [交付记录](../../doc/agent/VERIFICATION.md)。
