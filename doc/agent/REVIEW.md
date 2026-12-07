# 给独立审查 AI 的任务说明

执行本文审查任务时，请审查 package/doc/agent 中的 Agent 开发层方案，**只读审查，不直接修改正式源码或文档**。当前基线为 SPEC/CONTRACT v0.3、DESIGN/TASKS v0.2，均未实施；C08.1 单列待实现的 Harness 扩展，不能把文档修订当作底层能力已经存在。

## 背景

DreamWeaver 已有 Harness v1，包含 Message Layer、Execution Engine、Capacity Host、Persistence、Self-Evolution，复用 Core 管理生命周期。现在设计其上的通用 Agent SDK：普通开发者通过少量配置选择供应商/模型、工具和可选能力；高级开发者能够替换完整编排，自行组合上下文、记忆、验证和子 Agent。上下文/记忆不是唯一算法或唯一存储，具体策略效果留给后续实验。本轮交付的是设计文档，不是运行实现。

## 阅读范围

先读 [SPEC](SPEC.md)，再读 [CONTRACT](CONTRACT.md)、[DESIGN](DESIGN.md)、[TASKS](TASKS.md)。模型来源参见 [MODEL_PROVIDERS](MODEL_PROVIDERS.md)。

核对已存在的 Harness 时，至少查看：

- package/doc/v1/CONTRACT.md、DESIGN.md；
- package/harness/src/index.ts、contract/types.ts；
- 必要时查看 capacity/node.ts 和对应执行/客户端实现，确认接缝真实存在。

不要理解或修改仓库的其他 packages；不要把新文档的接口当作已经存在的 SDK。不要因已有 Harness 测试通过就认定新增接口通过验收。

## 已确认的产品约束

1. 函数和模型凭证留节点，调用端只需 Ref。
2. 模型由 DreamWeaver SDK 配置接入；用户无需自行注册模型 Capacity。
3. 模型请求结果不明时暂停核对，不自动再计费；管理员接受重复计费风险后的重试仍沿原 Action。当前 allow_retry 只接受安全重试证明，风险授权须审查 C08.1 的独立扩展。
4. 编排实际 I/O 受 Harness 管理，不建第二套调度/恢复系统。
5. 上下文/记忆按需选择与组合，首版用轻量实现证明接缝，不造完整算法库。
6. 最小改动，只保留 TASKS K1–K4 的核心验证并复用既有证据。契约条款不逐项转成测试；先静态审查，只有具体缺陷或难以判断的关键风险才补最小验证，不要求覆盖率、逐字段/错误码测试或全组合矩阵。

## 请重点质疑

- 类型是否可表达真实模型协议，必要的工具关联和供应商状态是否丢失。
- caller / node / Provider 依赖是否真正分离，包导出方案能否落地。
- manifest 固定/初始化是否闭合，预算成本是否合理，同 Ref 多节点空窗是否被如实限制。
- registerPolicy 与 prepare 清单能否支撑准确白名单部署；静态 owner/grant 的 admission 是否满足发起端选择策略这一前提，execution/reconciliation 是否遗漏门禁。
- 仅当前直接 Action 阻塞时 wait 能否返回；分页、终态竞争、超时、RPC 错误和身份是否一致；是否如实说明父 wait 不递归诊断子树。
- allow_model_retry 是否保持旧 allow_retry 的安全证明语义；准确 Ref 白名单、最近核对报告、显式风险接受及一次批准一次派发是否闭合，旧服务是否明确拒绝。
- 未知模型结果、普通工具异常和确定业务失败是否被混淆。
- provider 块在 providerState=null 时是否仍检查绑定；模型/context/初始化的失败是否有明确转移，是否保留原 Issue。
- 替代编排是否真正替换整个循环；默认 transcript 上限和固定引用保留是否可恢复。
- TASKS 是否覆盖 A01–A13，是否把未来策略、真实模型证据或未实现协议混成已交付。
- 是否有不必要的新抽象，是否能用更少机制满足同一保证。
- 验证是否复用了核心场景、已有 Harness 回归和可运行示例，是否把完成判据误拆成大量细小测试或在 AG09/AG10 重复验收。

## 输出格式

先给结论：可进入实施 / 修订后可实施 / 存在阻塞性问题。每条问题提供严重度、文件与章节、具体触发场景、违反的目标/保证、最小修复和必要验证；区分确定缺陷、待验证假设及偏好建议。不要仅凭概念类比提出新模块或扩大首版范围。

若没有发现阻塞项，请明确说没有，并列出尚需实施证据的边界。不要为了凑数量制造问题，不要求先做大规模性能测试。最终给出可从哪个 AG 任务开始及哪些问题必须先解决。
