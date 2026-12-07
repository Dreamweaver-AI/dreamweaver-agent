# 从问题检索到可引用的原文

先读 RAG 和 DPR，弄清哪些段落会进入生成模型。再比较三种图中的一条边分别代表什么。若任务是定位某份实验方案，文档指向原稿页的链接可以直接使用。若任务是归纳整批实验反复出现的限制，跨文档实体和社区摘要才是值得验证的表示。

## 本地原文与阅读顺序

原文收录于 2026-12-04。点击论文名称可离线阅读，页码从 PDF 第一页算起，最后一列给出归档版本和出处。

| 论文 | 优先读什么 | 带着什么问题读 | 原文出处 |
| --- | --- | --- | --- |
| [Lewis 等 · Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks](lewis-2020-rag.pdf) | 第 2–4 页的 RAG-Sequence、RAG-Token 和训练目标 | 整段输出依赖同一段落，与不同生成位置可以依赖不同段落，两种情况怎样汇总检索证据？ | [NeurIPS 2020](https://proceedings.nips.cc/paper/2020/hash/6b493230205f780e1bc26945df7481e5-Abstract.html) |
| [Karpukhin 等 · Dense Passage Retrieval for Open-Domain Question Answering](karpukhin-2020-dpr.pdf) | 第 2–3 页的双编码器与训练目标，第 5–7 页的召回实验 | 问题和段落怎样变成可比较的向量？查询换一种说法，正确段落能否进入前 k 项？ | [EMNLP 2020](https://aclanthology.org/2020.emnlp-main.550/) |
| [Malkov、Yashunin · Hierarchical Navigable Small World Graphs](malkov-2018-hnsw.pdf) | 第 4–6 页的插入和近邻搜索算法 | 这里的边连接相近向量。固定向量后，近似搜索相对精确搜索省多少时间，又漏了哪些近邻？ | [arXiv:1603.09320v4，2018](https://arxiv.org/abs/1603.09320v4) |
| [Guo 等 · LightRAG](guo-2025-lightrag.pdf) | 第 3–5 页的建图、双层检索和增量更新 | 局部实体与较高层的关系或主题分别能回答什么？新增或修订材料时，要重新处理哪些内容？ | [Findings of EMNLP 2025](https://aclanthology.org/2025.findings-emnlp.568/) |
| [Edge 等 · From Local to Global](edge-2025-graphrag-v2.pdf) | 第 4–6 页看图构建、社区摘要和全局回答，第 7–9 页看全局问题的评估 | 面对“这些实验共同遇到了什么问题”，摘要怎样跨文档组织证据？要核验其中一个结论，还需要哪些原始片段？ | [arXiv:2404.16130v2，2025 修订](https://arxiv.org/abs/2404.16130v2) |

## 论文如何对应到可接入的实现

| 候选 | 实际使用的信息 | 对照时固定什么 |
| --- | --- | --- |
| Qdrant 稠密向量检索 | 编码器提供向量，Qdrant 完成向量搜索。DPR 是编码与排序的背景，HNSW 是近似近邻索引的算法依据。Qdrant 还提供带过滤条件的索引。 | 使用同一编码器、分块和项目范围。单测索引时，用同一批向量的精确近邻作参照。[Qdrant 索引文档](https://qdrant.tech/documentation/manage-data/indexing/) |
| DataStax `graph-retriever` | 从向量命中出发，沿元数据定义的边走到其他材料。项目计划里的“引用原稿第几页”就是一条可核验的边。此候选的直接依据采用维护者的指南和实现。 | 固定向量和结果名额，只改变是否沿引用扩展。记录边的方向、起点数和遍历深度。[边的定义](https://datastax.github.io/graph-rag/guide/edges/) · [遍历策略](https://datastax.github.io/graph-rag/guide/strategies/) |
| HKUDS LightRAG | 论文描述实体与关系的双层检索。候选服务 v1.5.8 的 `/query/data` 可取回证据，`naive` 查询文本块向量，`mix` 结合图与文本块。 | 固定语料、生成模型、重排设置和最终输入预算。单独统计从零建图及更新成本。[v1.5.8 查询接口](https://github.com/HKUDS/LightRAG/blob/v1.5.8/lightrag/api/routers/query_routes.py) |
| Microsoft GraphRAG 全局查询 | 从材料中抽取实体图，生成社区摘要，再根据多个摘要回答全局问题。社区摘要属于派生材料。 | 用跨文档归纳题比较覆盖率，逐条核对结论能否追到原文，另记构建社区摘要的成本。[作者项目与论文](https://www.microsoft.com/en-us/research/publication/from-local-to-global-a-graph-rag-approach-to-query-focused-summarization/) · [全局查询](https://microsoft.github.io/graphrag/query/global_search/) |

## WeaverLab 已做的对照

本地试跑取自 `WeaverLab-Pi/experiments/implementation-plan/plan/v1` 的 5 个项目，共 20 份计划文档、55 页原稿和 72 条不同的文档或页码引用（按源文档去重）。评审问题取自 `experiments/research-plugin-evals/cases/implementation-plan`，每个项目取前两条，各查一份指定计划，再合成一道需要两份计划的问题。

| 相同输入，每题在本项目内取前 3 项 | 纯向量 | 向量加一步引用遍历 |
| --- | ---: | ---: |
| 单项要求，命中指定的数据或方法计划 | 5/10 | 7/10 |
| 合并要求，同时命中两份指定计划 | 0/5 | 0/5 |

两组共用 `paraphrase-multilingual-MiniLM-L12-v2` 向量。纯向量取相似度前三，图组以两项为起点，沿文档显式引用双向扩展一步，最多取三项，使用 `graph-retriever 0.8.0` 的 `Eager`。例如 SAM3 的方法题中，图组把方法设计文档带回了前三。复跑得到相同结果。这个分数衡量指定文件定位，检出的原稿页也可能包含能回答问题的证据。LightRAG 和 Microsoft GraphRAG 的效果仍待实测。

下一轮保留五道双文档失败题，再按项目留出独立题目。给每题标出可接受的原文片段组合，固定回答模型和可见证据的 token 预算，分别计数“证据找齐”“答案正确”“引用支持结论”。首次建库、修订一份旧材料以及单次查询的耗时和模型用量分开记录。这样能判断图的收益出现在检索、作答还是资料更新阶段。
