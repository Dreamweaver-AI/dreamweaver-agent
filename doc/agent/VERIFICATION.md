# Agent 开发层交付记录

日期：2026-11-06。基线：`a336900dca83fcad39f3d018f7dc0cd0ef7354a3`；本轮为未提交的工作区实现，无新提交、推送或发布。范围仅 package。原有 package/README.md 改动和历史证据目录未覆盖。

## 实现与支持范围

- `agent/src/contract`：公共类型、严格定义字段、Ajv 8.20.0 的 JSON Schema 2020-12 子集；不做转换或默认值注入。
- `agent/src/definition`：纯定义/能力安装、完整非秘密绑定、摘要执行 Ref、manifest、registerPolicy、prepare 精确清单和节点生命周期。初始化仅一份，由所有策略共用；即使首步直接 complete 也有持久 manifest。
- `agent/src/orchestration`：有界默认模型—工具循环、context 顺序调用、批次预检、事实消费、失败/取消/超时处理。Driver 不发起模型或存储 I/O。
- `agent/src/client`：Ref 句柄、start/invoke/get/wait/cancel；原 requestKey/runID、期限、外部中止和直接等待动作 blocked 检查。无自动重建任务。
- `capacities/model`：Responses 与 Messages 原生结构适配；动态 SDK、零自动重试、绑定校验、未知时 unresolved。参数与功能矩阵见 [MODEL_PROVIDERS](MODEL_PROVIDERS.md)。
- `capacities/context` / `memory`：完整历史/近期完整轮次；独立 SQLite 持久日志 all/latest 两种实质配置，可信作用域、原 actionID 幂等写与固定 revision/digest 读取。
- `examples/agent` / `Lab/export-agent.ts`：独立调用者、部署清单交接、恢复/显式风险批准、完全替代的编排、显式父子委派、公开事实导出。

根 SDK 入口未增加 Agent 工厂或私有运行接口。新增 `@dreamweaver/harness/agent`、`@dreamweaver/harness/model`；模型 SDK 只在依赖创建时动态导入。节点 reportSpool 沿用 Harness，未增加 Agent 持久队列。

## 实际命令与结果

工作目录均为 `C:\Dev\dreamWeaver\package`。

| 命令 | 结果与证据范围 |
| --- | --- |
| `npm.cmd view ajv/openai/@anthropic-ai/sdk version license`（分别执行）及 `npm.cmd install --save-exact ajv@8.20.0 openai@7.53.0 @anthropic-ai/sdk@1.6.0` | 锁定实际依赖和许可；没有上游源码复制 |
| `npm.cmd run typecheck` | build、项目源/示例类型、既有 consumer 类型检查通过；公开示例使用新增子路径 |
| `npm.cmd run test:agent` | K1–K4 最终联合运行通过；共享一个核心文件和协议夹具，无字段/Provider 组合矩阵 |
| `node --import tsx --test --test-name-pattern=K1 agent/test/core.test.ts` | 首轮 K1 曾遇到一次 Harness 查询 TRANSPORT_UNCERTAIN；定向复查与后续联合运行均通过。未加入自动网络重试掩盖它；该错误带原 requestKey/runID |
| `node --import tsx --test --test-concurrency=2 harness/test/t15-resolve-http.test.ts harness/test/t15-resolve-service.test.ts harness/test/t12-cancel-budget.test.ts harness/test/t14-ancestor-gates.test.ts harness/test/t13-child-boundaries.test.ts harness/test/t13-execution-policy.test.ts` | 受影响既有回归通过：安全证明/损坏证明、管理权限撤销、revision/取消竞争、祖先取消门禁、子 Run 限制和固定/当前策略授权 |
| `$env:RUN_REAL_AGENT='yes'; node --import tsx examples/agent/real.ts` | 真实 DeepSeek deepseek-flash：Responses 和 Messages 各 2 次模型 execute、1 次工具执行，均 succeeded；[原始脱敏验收数据](real-service.json) |
| `npm.cmd pack --dry-run --json`（由脚本读取结果） | 两个新 JS/d.ts 入口和 THIRD_PARTY_NOTICES 均进入包清单；未生成/发布 tarball |
| `git diff --check -- .` | 无空白错误。只报告既有工作树的 CRLF/LF 提示 |

未运行整个 Harness/Core 的全部测试。已运行受影响回归与必要 SDK 集成；没有据此声称所有平台/故障矩阵均已验收。

## 独立审查后的最小修复（2026-11-06）

| 问题 | 修复与复核结果 |
| --- | --- |
| 风险重试批准后撤销 Agent 权限，执行前只检查 Capacity 权限 | 批准、认领与 execute intent 共用原业务主体的 Agent/Capacity 权限及模型白名单检查。K2 在批准后、execute intent 前仅撤销 Agent 权限，确认请求数和 executionCount 不增加；恢复权限并重建节点后，仍沿原 Action 消费原批准一次 |
| Messages 的 model_context_window_exceeded 被当作未知协议异常 | 映射为 incomplete。K1 共用夹具返回该结束原因及工具调用，确认 Run 以 MODEL_INCOMPLETE 结束，未执行其中的工具或再次请求模型 |
| 每次请求编译工具 schema，导致共享 Ajv 持续保留 schema 和生成代码 | 共享实例只校验 schema 结构，业务 schema 使用短生命周期编译器。进程内探针重复 50 次有效及 50 次无效 schema 校验，共享缓存保持 8 项，生成代码引用数量不变；已有验证器仍拒绝类型错误和额外属性 |

修复后 `npm.cmd run typecheck`、`npm.cmd run test:agent`（仍为 K1–K4 四组）及 `node --import tsx --test --test-name-pattern=allow_retry harness/test/t15-resolve-http.test.ts`（既有 3 项）均通过。缓存探针没有新增测试文件或测试矩阵；本次修复未调用真实模型，未提交或推送。

## 业务试用：项目文档问答（2026-11-06）

入口为 [docs.ts](../../examples/agent/docs.ts) 和 [docs-worker.ts](../../examples/agent/docs-worker.ts)，调用端复用 caller.mjs，运行步骤见 [示例说明](../../examples/agent/README.md)。仅读取 doc/agent 的固定 Markdown 清单，使用检索和按行读取两个工具；未修改 SDK/Harness 内核，也未引入记忆或向量服务。

新增示例的 `npm.cmd run typecheck` 通过。一次本地工具探针确认检索、行号/摘要读取及目录外路径拒绝。首轮真实 DeepSeek 任务使用 3 次模型 execute、4 次工具 execute；独立调用进程没有模型凭证，重复调用返回同一 Run，Action 身份和 executionCount 不变。运行数据及原始证据保留在被 Git 忽略的 `.artifacts/agent-docs/`，没有删除协调库或重建原任务。

首轮验证命令的 PowerShell 管道将中文问题转换成了问号，模型按剩余的 allow_model_retry 关键词作答。因此该轮只证明调用流程、工具协作和原请求复用，不能作为完整中文问题的准确性验收；[acceptance.json](../../.artifacts/agent-docs/acceptance.json) 已明确标注此限制。首次节点启动另因内联命令的 --input-type=module 被工作线程继承而失败，发生在提交前；移除该验证参数后启动成功，未修改 Harness。

用户批准追加最多 3 次模型请求后，使用 UTF-8 身份文件提交新任务 `docs-unknown-model-zh-1`，Run 为 `355ce2ef-d513-4019-b6cf-15c2d876e46e`。实际模型 execute 3 次、工具 execute 4 次，各 Action 仅执行一次；持久 Run.input 与完整中文问题一致。问题覆盖“结果不明时默认怎么办、人工重试有哪些条件”，答案的暂停核对、权限/白名单、状态/预算、核对证明及一次性授权等核心语义与 CONTRACT C08/C08.1 一致。12 处引用均位于实际工具返回范围，且文档摘要匹配。成功结果汇总为 input 6897、output 1086、total 7983 token，实际费用未计算。

本轮调用端 wait 曾返回 `TRANSPORT_UNCERTAIN: Run changed during query`；核对发现原任务已 succeeded。保留原身份，在只启动协调端、没有执行节点的情况下，两次独立调用进程均取回同一 Run 的相同结果，Action ID/executionCount 不变，没有重新提交或新增模型请求。未修改客户端以掩盖查询错误。原始事实、机器摘要及可读答案分别见 [facts-zh.json](../../.artifacts/agent-docs/facts-zh.json)、[acceptance-zh.json](../../.artifacts/agent-docs/acceptance-zh.json)、[answer-zh.md](../../.artifacts/agent-docs/answer-zh.md)。这完成了一个代表性中文问题的业务验收，不代表通用问答准确率评测；无新增测试矩阵，验收后节点已关闭、运行数据保留。

## 核心场景结论

K1：独立 Node 进程仅加载 SDK 调用端，移除 API_KEY 环境并以模块加载钩子拒绝 Provider SDK/目标模块；精确白名单下无记忆模型—工具—模型成功。两份协议夹具保留 encrypted_content / signature 至下一次请求。共用初始化支持首步完成的自定义策略；确定 MODEL_AUTH 失败保留原 Issue，不再派发。真实服务另外验证，不以替身替代。

K2：模拟 submit 已接管但回执丢失，用原 requestKey 找回原 Run，同键重投返回同 runID。首个模型与工具已提交、第二个模型断连时，模型请求停在 2 次、工具 1 次；节点重建不重跑已提交结果。wait 找到直接模型 Action 阻塞；单次探测 timeout 不创建新任务。recheck-only 留存 unresolved 后，旧 allow_retry 仍拒绝；明确风险批准沿原 Action 增加一次 execute，同键批准返回同回执。最终模型请求 3 次、工具仍 1 次，固定请求不变、该模型 Action executionCount=2。

K3：另一主体即使具有目标 Ref 白名单也无法访问 alice 的 scoped memory，模型 I/O 为零；业务 input 中伪造主体/namespace 无效。普通调用者无法风险批准，未进协调端精确白名单的模型也无法风险批准。跨绑定 provider 块在 providerState=null 时仍于发送前拒绝。其他取消/预算/授权资格复用上表回归与门禁静态核对。

K4：自定义策略显式 read → model → append，all/latest 分别读取多条/最新单条。节点重建后仍读取独立 SQLite；另进程确认持久数据并改变存储，已提交读取事实在后续 frame 中保持旧值。两个 context 策略对同一历史分别返回 3 条和最近 1 条完整消息。父策略产生真实子 Run，remoteRunID、rootID、parentActionID 可查；子 Run 阻塞时父 wait 返回 timeout，再沿 remoteRunID 定位到子 blocked。取消和根预算继承接线沿 Harness，使用既有回归证据。

## A01–A13 追踪

| 要求 | 结论及证据 |
| --- | --- |
| A01 配置即用 | 已验证；K1、真实 real.ts、worker.ts 不手写默认 Driver/模型 Capacity |
| A02 多协议 | 已验证；两协议夹具与 DeepSeek 两协议真实往返；原厂 OpenAI/Anthropic 未测 |
| A03 分离部署 | 已验证；K1 独立 caller 进程，无目标代码导入或模型凭证 |
| A04 原任务身份 | 已验证；K2 丢回执、原键查询/重投、未知暂停、原 Action 一次风险派发 |
| A05 工具闭环/恢复 | 已验证；真实模型工具往返与 K2 已提交模型/工具复用 |
| A06 替代编排 | 已验证；K4 remember 完全替换默认循环，不扩展 Harness |
| A07 按需能力 | 已验证；K1 无 memory、图、向量依赖 |
| A08 组合接缝 | 已验证；K4 context all/recent、memory all/latest 及明确调用顺序 |
| A09 授权/恢复依据 | 已验证；K3 拒绝、K4 原读取事实；三阶段覆盖前提静态核对 |
| A10 明确失败 | 已验证；类型/严格 schema、K1 确定失败、K3 未授权/跨绑定拒绝；未实现协议显式拒绝 |
| A11 委派 | 已验证；K4 真实父子关联与子树诊断，根预算/取消复用 Harness 回归 |
| A12 版本/用量 | 已验证；manifest/执行 Ref 固定及公开事实导出；真实 usage 与 Action 对应 |
| A13 可诊断 | 已验证；K1 失败、K2 直接阻塞/timeout/错误身份、K4 子树定位；取消路径复用既有回归 |

## Harness 契约修改范围

只实施已知 C08.1 扩展：ActionResolution/严格 RPC 校验增加 allow_model_retry + acceptDuplicateCharges=true；协调端 modelRetryTargets 默认空、精确 Ref；resolveAction 核验最近完成 recheck-only 的原 unresolved 报告；原命令关联风险接受、操作者及 reportID。认领/execute intent 的既有 authorizeRetry 重新检查管理权限、原业务主体权限和白名单，一次性授权仍由原 execute intent 原子消费。

原 allow_retry 继续要求 retryable 安全证明。没有新增数据库表、修改 Action ID/固定请求、重置次数、绕过取消/授权、伪造 retryable 或从 Agent 直写私有表。底层文档的类型声明、管理规则和设计已同步；旧协调端按严格校验拒绝新分支。

## 限制与缺证

- 首版要求的两种协议已取得真实服务证据；证据仅来自 DeepSeek 兼容服务。OpenAI/Anthropic 原厂兼容性、其他模型和更广参数组合仍待各自外部验收，未调用其他凭证。
- Chat Completions、图片、JSON Schema 模型输出、流式增量/调用端流式、托管工具、通用结果查询未实现；配置明确拒绝，不把类型预留当功能。
- 默认 transcript/模型轮数有界；context/memory 为轻量示例，不是生产记忆算法库。没有图/向量服务、任意跨主体共享、自动引用 GC 或通用 ContentReference 存储服务。
- manifest 可检查非秘密行为绑定，无法证明任意闭包代码一致。相同 Agent Ref 的多节点一致性由部署保证；旧节点/绑定/策略需保留。初始化前一致性没有新的全域注册机制。
- wait 诊断只覆盖当前 Run 和直接等待动作；非事务快照，不自动遍历子树。记忆读取可能重复产生服务开销，已提交事实始终优先复用。
- 本机多进程证据不是双机/断电证据；没有新增长期负载、吞吐、覆盖率或测试数量门槛。费用汇总不是完整账单，未知为 null。
