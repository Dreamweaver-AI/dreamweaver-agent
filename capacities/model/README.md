# 模型能力

状态：已实现 Responses / Messages 受管理适配。文本和本地工具可用；图像、结构化输出、流式、Chat Completions 未实现且拒绝。

用户通过 Agent SDK 选择供应商和模型；这里负责供应商配置解析、客户端装配、请求/响应/流式事件适配，以及 Harness 受管理模型动作接入。凭证留在执行节点。

优先复用 OpenCode 与成熟 Provider 的适配逻辑；采用固定来源版本并记录必要改动。用户不必导入供应商 SDK，Agent 编排也不依赖供应商私有响应结构。

开发依据：[Agent SPEC](../../doc/agent/SPEC.md)、[CONTRACT](../../doc/agent/CONTRACT.md)、[DESIGN](../../doc/agent/DESIGN.md)、[TASKS](../../doc/agent/TASKS.md)。[模型来源记录](../../doc/agent/MODEL_PROVIDERS.md) 只维护上游依据与复用要求；本目录不重复维护协议。
