# 用跨会话记忆接续长期实验

假设项目先确认了 v1，随后出现 v2 草稿，再后来负责人确认了 v2。一个新 Run 既要能说出当前有效版本，也要能回答“在第二个时间点，当时批准的是哪版”。读下面三篇时，可以用这个例子区分历史记录、事实有效期和可回读的批准依据。

## 本地原文与阅读顺序

原文收录于 2026-12-04。点击论文名称可离线阅读，页码从 PDF 第一页算起。

| 论文 | 建议先读的 PDF 页 | 对照什么 | 原文出处 |
| --- | --- | --- | --- |
| [Chhikara 等 · Mem0](chhikara-2025-mem0.pdf) | 第 3–5 页看记忆抽取、更新以及图版本，第 13–14 页看延迟和维护开销 | 新对话里什么会写入、合并或删除？如果把“提出 v2”压缩成“采用 v2”，错误是在写入阶段还是读取阶段发生的？ | [arXiv:2504.19413v1，2025](https://arxiv.org/abs/2504.19413v1) |
| [Rasmussen 等 · Zep: A Temporal Knowledge Graph Architecture for Agent Memory](rasmussen-2025-zep.pdf) | 第 2–5 页看事件、实体、事实边及其时间字段 | 一条事实何时在业务中有效，系统又在何时获知它？一份迟到的批准记录可以检验这两个时间是否被混淆。 | [arXiv:2501.13956v1，2025](https://arxiv.org/abs/2501.13956v1) |
| [Wu 等 · LongMemEval](wu-2025-longmemeval.pdf) | 第 4–5 页看题目、评估口径，第 7–10 页看索引、检索和阅读环节的对照 | 这是评测论文。抽取、跨会话推理、时间推理、知识更新和证据不足时的弃答，可分别转成项目用例。 | [ICLR 2025 会议原文](https://proceedings.iclr.cc/paper_files/paper/2025/file/d813d324dbf0598bbdc9c8e79740ed01-Paper-Conference.pdf) · [作者的评测仓库](https://github.com/xiaowu0162/LongMemEval) |

## 对应实现

- **现有 SQLite journal** 按受信任的作用域追加记录，可按修订和摘要回读。`latest` 读最近一条，`all` 读最近至多 16 条。写入 17 条记录后再查最早的批准决定，就能检验这个读取窗口的影响。[本地实现](../journal.ts) · [跨 Run 读写测试](../../../agent/test/core.test.ts)
- **Mem0 OSS** 可作为抽取与更新记忆的候选。论文中的图版本记作 Mem0ᵍ。上游 v3 迁移文档把图记忆列为平台能力，因此评测表应写明使用 OSS 或 Platform、实际 SDK 版本以及启用的配置。[OSS 迁移说明](https://github.com/mem0ai/mem0/blob/main/docs/migration/oss-v2-to-v3.mdx) · [Node 接口](https://github.com/mem0ai/mem0/blob/main/skills/mem0/client/node.md)
- **Graphiti** 是 Zep 论文所述时序图的开源实现候选。可单测事实失效、历史时间查询和出处回读。托管 Zep 与开源引擎的版本和配置各自记录。[Graphiti 作者仓库](https://github.com/getzep/graphiti)

## WeaverLab 待验证的问题

1. 给各候选相同的项目授权和同一份按时间排序的事件。先只提供 v1 批准与 v2 草稿，开启新 Run 后询问当前方案。预期是 v1，并能指出对应批准记录。
2. 再提供 v2 的正式批准，分别问“现在执行哪版”和“批准前执行哪版”。分别计当前版本准确率、历史时间点准确率、批准出处可回读率。把负责人确认和 Agent 自己的观察分别标注。
3. 留出一个从未得到确认的决策，检查系统能否说明证据不足。隔离项目并固定回答模型与检索预算，保存写入回执、检索结果和最终答案，就能定位哪一步引入了错误。写入与更新成本单列，覆盖随月份增长的历史。

上述业务题用于下一轮项目评测。论文中的基准成绩保留其原有数据和模型条件。
