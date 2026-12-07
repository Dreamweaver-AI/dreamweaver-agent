# Agent 开发层

状态：开发实现已落地；实际支持与验证见 [交付记录](../doc/agent/VERIFICATION.md)。

目标：用户通过简单 API 选择和组合能力，构建自己的 Agent；普通任务使用默认编排，复杂需求可以替换策略或自定义 Driver。

## 目录职责

- `src/contract/`：Agent 开发层契约，复用 Harness 已有类型，不复制底层协议。
- `src/definition/`：Agent 定义、配置、能力绑定与版本固定。
- `src/orchestration/`：将决策流程和继续点转换为 Harness Driver 的受管理动作。
- `src/orchestration/strategies/`：按实际需求实现默认循环、规划、验证和协作策略。
- `src/client/`：调用句柄、提交、等待、查询和取消的便捷封装。
- `src/app/`：单个可信本地应用的启动、精确授权与资源管理，公开入口为 `/app`，任务调用复用 `AgentClient`。
- `test/`：K1–K4 核心运行验证。

## 边界

函数和凭证留在执行节点；调用方通过 Agent 引用提交任务，无需安装目标实现。便捷 API 必须保留请求身份、等待超时、取消和恢复语义。

模型、工具及需要 I/O 的记忆操作通过受管理动作执行。编排层不另建调度、重试或恢复引擎，不读取 Harness 私有数据库。具体能力通过契约装配，Harness 不反向依赖本层。

默认由用户通过 SDK 选择供应商与模型；节点持有凭证，内部适配各家协议。用户无需导入供应商 SDK 或注册模型 Capacity。原生客户端注入属于可选高级扩展。

公开语义见 [CONTRACT](../doc/agent/CONTRACT.md)，机制见 [DESIGN](../doc/agent/DESIGN.md)，状态见 [TASKS](../doc/agent/TASKS.md)。[模型来源记录](../doc/agent/MODEL_PROVIDERS.md) 保留复用依据；具体上下文与记忆策略留待后续实验。可运行用法见 [SDK 示例](../examples/agent/README.md)。

文档入口：[Agent 文档](../doc/agent/README.md)。
