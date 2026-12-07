# 具体能力

状态：已实现 model 两协议及 context/memory 轻量示例，其余目录为后续扩展。

与 `harness/src/capacity/` 区分：Harness 的 Capacity Host 负责装配、校验授权与受管理执行；这里提供具体能力实现。

| 目录 | 职责 |
| --- | --- |
| [model/](model/README.md) | 配置式供应商选择、模型协议适配与受管理执行 |
| [retrieval/doc/](retrieval/doc/README.md) | 检索选型资料，涵盖向量检索、引用图和自动构建的知识图谱 |
| [context/](context/doc/README.md) | 上下文检索、筛选、摘要和组装 |
| [memory/](memory/doc/README.md) | 记忆的写入、更新、检索和遗忘 |
| `tools/` | 检索、文件操作和其他外部工具 |
| `verification/` | 基于证据核验业务结果 |
| `perception/` | 多模态和环境感知 |

各能力的 `doc/README.md` 将本地论文、对应的上游实现和真实项目中的验证问题放在一起。已有试验注明数据与配置，候选方法保留待验证的问题。

各能力按需要建立自己的契约、实现和测试。能力通过 Ref、版本和配置装配；凭证及实际运行依赖由宿主注入。不同记忆用途允许采用不同存储，不预设统一存储或固定策略。

能力使用自身的存储接口，不直接读写 Harness 私有运行表。需要多个独立恢复步骤的流程由 Driver 或子 Run 编排，避免藏在单个不透明 Capacity 中。具体实现必须声明并验证其恢复与外部效果语义。
