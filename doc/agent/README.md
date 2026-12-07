# Agent 开发层文档

状态：**开发实现已落地，尚未冻结为稳定发布 API**。日期：2026-11-06。

目标：用户用简单 SDK 选择和组合模型、工具、上下文、记忆与编排，构建自己的 Agent；可靠运行复用现有 Harness。具体记忆和上下文策略通过后续实验优化，不在内核固定一种算法。

## 阅读顺序

| 文档 | 回答的问题 |
| --- | --- |
| [SPEC.md](SPEC.md) · v0.3 | 要交付什么、哪些范围必须支持、A01–A13 验收 |
| [CONTRACT.md](CONTRACT.md) · v0.3 | 用户/节点/能力接入类型、版本、作用域、错误和恢复行为 |
| [DESIGN.md](DESIGN.md) · v0.2 | 模块依赖、编译与装配、Provider 适配、继续点和客户端机制 |
| [TASKS.md](TASKS.md) · v0.2 | AG01–AG10 实施依赖、交付物和必要验收 |
| [MODEL_PROVIDERS.md](MODEL_PROVIDERS.md) · v0.4 | OpenCode 来源基线和复用登记要求 |
| [REVIEW.md](REVIEW.md) | 可交给其他 AI 的审查说明 |

公开语义只在 CONTRACT 定义；DESIGN 写机制，TASKS 写交付/验证。既有底层语义以 [Harness CONTRACT](../v1/CONTRACT.md) 为准。

已识别的底层前置是 CONTRACT C08.1：现有 allow_retry 要求安全证明，不能授权仍为 unresolved 的模型请求。独立的人工风险重试分支已按 AG02/AG03 同步契约并实现；默认白名单为空，不自动批准风险。

## 本稿的重要选择

- 定义和凭证留节点，调用者只持有 Agent Ref。
- 默认工具循环简单且有界，自定义策略可整体替换。
- 模型结果不明时暂停核对，不自动产生第二次模型费用。
- 上下文/记忆是按需绑定的能力；首版只用轻量实现验证替换、作用域和恢复依据。
- 首版 scope 采用宿主静态 owner/grant，动态跨主体共享授权留后续协议。
- 节点通过 registerPolicy 登记宿主策略、prepare 导出精确部署清单；admission 的强制校验要求发起节点也选择该策略。
- wait 检查当前 Run 和直接等待动作；委派子树通过 remoteRunID 定位，不把父等待超时解释为子树没有阻塞。
- 默认历史明确限制大小；大历史由能力及固定引用处理，不宣称无限上下文。
- 先增加现有包的 agent/model 子路径，不另建一套 workspace 或执行内核。

可运行入口见 [SDK 示例](../../examples/agent/README.md)，实际命令、支持范围、A01–A13 结论见 [交付记录](VERIFICATION.md)。

源码职责：[Agent](../../agent/README.md)、[具体能力](../../capacities/README.md)、[实验目录](../../Lab/README.md)。
