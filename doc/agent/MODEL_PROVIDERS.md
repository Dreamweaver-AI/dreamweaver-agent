# 模型接入来源与复用记录

版本：v0.4；日期：2026-11-06。状态：已实施；采用锁定的官方 SDK，无上游源码复制。

本文保留来源和复用依据，不再维护第二套 API 草案。模型接口和恢复规则以 [CONTRACT C04、C07–C09](CONTRACT.md) 为准，适配机制见 [DESIGN D05–D06](DESIGN.md)，实施/验收见 [TASKS AG02、AG03、AG07](TASKS.md)。

## 1. 已确认的方向

用户通过 DreamWeaver SDK 的 Agent 定义选择 provider/model；节点装配凭证与客户端。无需用户手工定义模型 Capacity 或导入供应商 SDK。

借鉴 OpenCode 的配置解析、适配和能力声明，保留本项目已有 Harness 生命周期、提交、恢复与权限。模型供应商只是能力之一，不是 Agent 全部结构。首版目标协议为 OpenAI Responses、Anthropic Messages；Chat Completions 兼容入口按实际交付标明支持情况。

## 2. 已核对的 OpenCode 参考基线

此前来源核对记录：2026-11-06 通过 git ls-remote 获取 dev 快照 `21eaa626a37f77d7a8d80fa01997fa7d52506c97`，并读取：

- [provider.ts](https://github.com/anomalyco/opencode/blob/21eaa626a37f77d7a8d80fa01997fa7d52506c97/packages/core/src/provider.ts)
- [aisdk.ts](https://github.com/anomalyco/opencode/blob/21eaa626a37f77d7a8d80fa01997fa7d52506c97/packages/core/src/aisdk.ts)
- [LICENSE](https://github.com/anomalyco/opencode/blob/21eaa626a37f77d7a8d80fa01997fa7d52506c97/LICENSE)

该快照 provider.ts 同时有原生 Provider 和 AI SDK 前缀/加载入口；aisdk.ts 使用 LanguageModelV3 并转换模型请求/事件。不能简单将整个 OpenCode 描述为只有 AI SDK 包装，更不能混用不同版本的源码路径。上述只是候选参考基线，不是所有依赖的移植审计。

产品资料：[Providers](https://opencode.ai/docs/providers/)、[Models](https://opencode.ai/docs/models/)、[SDK](https://opencode.ai/docs/sdk/)。产品页面用于理解体验，实施依据需固定到实际包/提交。OpenCode SDK 调用其服务，不等于直接提供本项目所需的独立 Provider 层。

## 3. 复用边界

| 内容 | 处理 |
| --- | --- |
| provider/model 配置及协议选择 | 借鉴结构；适配本项目固定版本和节点配置 |
| 消息、工具调用、结束原因、用量和必要专属状态 | 优先采用成熟 Provider；不足部分做局部转换 |
| 流式解析 | 可以复用，事件仅接节点进度，完整结果仍交 Harness |
| 认证、连接池 | 改接 DependencyBinding，秘密留节点 |
| 模型能力目录 | 首版显式固定配置；不在恢复时重新拉在线目录 |
| Session、存储、事件总线、重试、Agent 循环 | 不移植，复用本项目机制 |
| UI、动态 npm 安装、OAuth 登录产品流程 | 非首版必要范围 |

AG02 已选择官方 SDK + 本地薄协议转换。对 OpenCode 固定 aisdk.ts 快照的 LanguageModelV3 转换方式作参考；也核对候选 @ai-sdk/openai 4.0.109 的发布元数据（Apache-2.0），未安装或宣称完成该候选包的语义验收。选择官方 SDK 的依据是可直接取得原生完整输出项和协议状态，少一层归一化；没有同时维护多套 Provider 后端。

## 3.1 本轮固定选择与核对结果

| 依赖 | 实际版本 | 核对与本地适配 |
| --- | --- | --- |
| openai | 7.53.0 / Apache-2.0 | src/client.ts 的 maxRetries 可设 0；responses.create 保留 output、status、usage、function_call、reasoning 条目并接受 signal |
| @anthropic-ai/sdk | 1.6.0 / Apache-2.0 | src/client.ts 的 maxRetries 可设 0；messages.create 保留 content 顺序、tool_use、stop_reason、thinking/signature、redacted_thinking 和 signal |
| ajv | 8.20.0 / MIT | Ajv2020 实际编译受限 schema；本地先拒绝未知关键词，不进行 coercion/default/removeAdditional |

准确版本与完整性来自本轮 `npm.cmd view`、安装包源码和 package-lock.json。版权/许可登记见 [THIRD_PARTY_NOTICES](../../THIRD_PARTY_NOTICES.md)。没有复制 OpenCode 或 SDK 源码；本地 `capacities/model/managed.ts` 负责自有类型转换。

SDK 只在 DependencyBinding.create 内动态加载，凭证只在这里解析。每次 execute 只调用一次 create，客户端与请求级 maxRetries 均为 0；fetchOptions.redirect=error 防止付费 POST 因重定向重发。未启用 SDK 的工具执行助手、供应商托管工具或 SDK 自带 Agent 循环。取消传入原 signal，但取消不证明未计费。

两协议都使用全历史请求；Responses 设置 store=false，不使用 previous_response_id。保留继续调用必需的 provider 块，wrapper 写入 adapter/bindingDigest；providerState 记录块摘要顺序，移除/改写/重排会被拒绝。没有可靠查询方案时 reconcile 明确 unresolved；responseID 只留作诊断，未假定可检索。

`examples/agent/fixture.ts` 是共用的两协议代表性 HTTP 夹具，保留 Responses encrypted_content 与 Messages signature；K1 验证下一次请求原样携带，K3 验证 providerState=null 时仍拒绝跨绑定块。K2 用同一夹具证明断连不自动重发。

## 3.2 实际支持矩阵

| 项目 | Responses | Messages |
| --- | --- | --- |
| 文本 / 本地函数工具 | supported（仍要求宿主逐模型声明） | supported（仍要求宿主逐模型声明） |
| 通用参数 | temperature、maxOutputTokens | temperature、maxOutputTokens、stop |
| providerOptions | reasoning.effort（none/minimal/low/medium/high/xhigh） | thinking.enabled + budget_tokens 或 thinking.disabled |
| 必要 provider 块 | reasoning 项（含不透明续接内容） | thinking / redacted_thinking（含 signature） |
| 图片 / JSON Schema 输出 / 流式 | unsupported | unsupported |
| 自动重试 / 托管工具 / 可靠结果查询 | 禁止 / 禁止 / 未提供 | 禁止 / 禁止 / 未提供 |
| 真实服务证据 | DeepSeek deepseek-flash Responses | DeepSeek deepseek-flash Messages 兼容入口 |

OpenAI Chat Completions 为明确未实现：即使配置使用该枚举值，prepare 返回 VERSION_UNAVAILABLE，不自动切换协议。未知模型不查询在线目录，不猜特性。没有原厂 OpenAI 或 Anthropic 凭证验收；不把 DeepSeek 兼容入口写成两家原厂已通过。

暴露给模型的工具 inputSchema 首版要求显式 `type: "object"` 根；prepare 和请求校验均拒绝其他根约束，不删除约束迁就协议。普通工具/能力的本地 schema 仍支持 C03 子集。

本轮真实服务使用用户授权的 DeepSeek_API_KEY 环境变量。[DeepSeek Responses](https://api-docs.deepseek.com/guides/responses_api/) 地址为 https://api.deepseek.com，[Messages 兼容入口](https://api-docs.deepseek.com/guides/anthropic_api/) 地址为 https://api.deepseek.com/anthropic，模型 deepseek-flash。只执行各 2 次模型请求；结果见 [real-service.json](real-service.json)。这验证两种不同交互协议，不代表所有模型、参数或模态均已验收。

## 4. 来源登记要求

参考快照根许可证为 MIT。实际复制时，保留适用版权和许可，并逐项记录：

| 字段 | 记录要求 |
| --- | --- |
| 原提交/包版本 | 固定标识，不只写 dev/latest |
| 原路径与本地路径 | 对应具体复用文件/函数 |
| 方式 | 依赖 / 原样复制 / 修改移植 / 仅参考 |
| 变更 | 参数、状态、重试、错误与依赖改动 |
| 许可 | 上游及实际依赖许可与随包声明 |
| 证据 | 关键协议夹具和对应验证结果 |

实施阶段建立 THIRD_PARTY_NOTICES 或等价记录，不能在未实际复用时虚构来源清单。本文不授予复制不兼容授权代码的许可；出现许可证或来源不明时改用可核实的实现路径。

## 5. 首版必须保留的复用约束

统一类型不等于只取文本；特别核对工具 ID、参数分片、拒绝/未完成、供应商续接状态和未知 usage。适配器不能自行执行用户工具或启动第二套 Agent 循环。

用户已选择模型请求结果不明时暂停核对。任何被复用 SDK 的隐式重发都必须禁用；可靠查询可以核对，查无结果不证明可重发。旧 provider 配置不可用时不改用新目标。

管理员接受重复计费风险后的再次执行使用已实现的 CONTRACT C08.1 独立扩展；allow_retry 仍不接受仅有 unresolved 的情况，适配器不得为满足它而伪报 retryable。provider 内容块与 providerState 均按 C07 显式绑定 adapter/bindingDigest；共用往返夹具包含跨绑定拒绝，不仅检查文本和工具参数。

具体类型、错误、scope、等待、版本和预算均引用 CONTRACT，不在本文复制。后续升级上游，只更新本记录及受影响转换/验证，不反向改变已固定的在途绑定。
