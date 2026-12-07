# 从一次可运行的资料查询开始

输入一个主题，查询函数返回它在仓库里的学习索引，查不到就返回 `{ source: null }`。下面用同一个函数看 LangGraph.js 的两种 API。

| 入口 | 业务作者写什么 | 调用方拿到什么 |
| --- | --- | --- |
| Functional API | `entrypoint(name, fn)` 把函数变成工作流 | `flow.invoke(input)` 返回函数的结果 |
| Graph API | `StateSchema` 声明共享状态，在 `StateGraph` 上用 `addNode` 注册步骤、用 `addEdge` 连线，最后 `compile()` | `graph.invoke(input)` 默认返回最终状态，节点可以只返回变更的字段 |

函数式工作流可以用 `task(name, fn)` 划出需要单独记录结果的步骤。需要恢复时，配置 `checkpointer`，调用时用 `configurable.thread_id` 标识线程。[Functional API](https://docs.langchain.com/oss/javascript/langgraph/functional-api) · [Graph API](https://docs.langchain.com/oss/javascript/langgraph/graph-api) · [持久化](https://docs.langchain.com/oss/javascript/langgraph/persistence)

## 跑一次

以下示例已用 Node.js 24 和 `@langchain/langgraph@1.7.7` 验证。在空目录执行 `npm install @langchain/langgraph@1.7.7 @langchain/core@1.5.2 zod@4.6.7`，将下面代码保存为 `demo.mjs`，运行 `node demo.mjs`。示例使用固定查找表，无需模型密钥。

```js
import { entrypoint, END, START, StateGraph, StateSchema } from "@langchain/langgraph";
import { z } from "zod";

const sources = new Map([["retrieval", "capacities/retrieval/doc/README.md"]]);
const findSource = ({ topic }) => ({ source: sources.get(topic) ?? null });

const flow = entrypoint("find-source", async (input) => findSource(input));
console.log(await flow.invoke({ topic: "retrieval" }));
console.log(await flow.invoke({ topic: "unknown" }));

const State = new StateSchema({ topic: z.string(), source: z.string().nullable().default(null) });
const graph = new StateGraph(State)
  .addNode("lookup", findSource)
  .addEdge(START, "lookup")
  .addEdge("lookup", END)
  .compile();
console.log(await graph.invoke({ topic: "retrieval" }));
```

第一条输出含 `source`，第二条的 `source` 为 `null`。图还会保留输入的 `topic`，因为节点只更新了 `source`。[函数入口源码](https://github.com/langchain-ai/langgraphjs/blob/2143e1d58a7ff5de754d6c4944e66e64f92e100d/libs/langgraph-core/src/func/index.ts) · [图构建器源码](https://github.com/langchain-ai/langgraphjs/blob/2143e1d58a7ff5de754d6c4944e66e64f92e100d/libs/langgraph-core/src/graph/state.ts)

## DreamWeaver 用什么拼接能力

**建议把每个 Agent 定义为一台可持久化的状态机。** 每次 Run 有自己的工作流状态。设计时先定任务输入和最终产出，再列出“当前步骤收到某种结果后，下一步去哪里”。需要跨步骤保留的数据构成这个 Agent 的状态。策略据此编排，Harness 负责执行动作、确认结果和保存继续点。

| 要表达的事 | 现有接口怎样承载 |
| --- | --- |
| 原始任务是什么，下次推进要带什么 | `run.input` 是原始任务。继续点 `{ entry, state }` 中，`entry` 标明回来后从哪一步继续，`state` 存后续步骤需要的值或引用。 |
| 哪些能力可用，这一步调用谁 | `defineAgent` 用别名绑定能力和子 Agent。策略的 `advance({ run, continuation, wake })` 选择目标，从任务输入、当前状态或已确认结果中取出对方契约需要的字段，派发 Action。 |
| 谁把结果接回来 | Harness 将已确认的动作结果作为 `Fact` 交回策略。策略按 `actionKey` 识别结果，生成带下一继续点的 `dispatch`，或用 `complete` 返回最终结果。能力可以写自己的存储，Run 的状态更新由策略决定。 |

最小例子是为上面的查询再接一步“读标题”。查询能力接受 `{ topic }`，返回 `{ source }`。命中时，策略把来源保存到继续点，并把 `{ source }` 交给读标题能力。未命中时直接结束。读标题这一步也可以委派给子 Agent。子 Run 在自己的状态上推进并返回终态结果，只有父策略可以据此决定父 Run 的下一状态。

第一版约定每个 Agent 在策略旁定义自己的状态类型，并在恢复时校验它。Harness 现有的公共表示是可序列化的 `Json`。新的 Agent 版本可以更换行为契约相同的能力绑定，继续使用原策略。跨 Run 的记忆由记忆能力保存。仓库已有“读记忆 → 调模型 → 写记忆”的组合，可对照实际代码。[Driver 与 Action 契约](../../harness/src/contract/types.ts) · [现有策略示例](../../examples/agent/strategies.ts)

## 最小调用

单步的业务函数仍然是 `findSource(input)`。宿主用 `defineAgent` 声明 Agent 并交给 `createAgentApp` 启动，调用方沿用已有接口。

```js
const result = await app.client.agent(reader.ref).invoke({
  requestKey: "lookup-r1",
  input: { topic: "retrieval" },
});
```

第一条验收只看两种输入。`retrieval` 返回仓库中真实存在的索引路径，`unknown` 返回 `{ source: null }`。两种情况都已通过本地 Harness 验证。等业务需要按查询结果选择下一步时，再引入分支。[现有最小运行示例](../../examples/agent/minimal.mjs) · [检索学习索引](../../capacities/retrieval/doc/README.md)
