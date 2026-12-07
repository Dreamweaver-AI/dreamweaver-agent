# T21：公共 SDK 接入示例

第一次使用，在 `package/` 目录运行下面两条命令即可。需要 Node.js **24.x**、npm 和可访问的依赖源；已有依赖时可跳过 `npm ci`。

```powershell
npm ci --workspaces=false
node examples/t21/scripts/demo.mjs normal
```

预期得到 `HELLO HARNESS`、`passed`，最后打印 `stopped`。启动器会构建并安装 SDK、启动服务与节点、配置示例凭证和默认版本，运行后自动关闭。第一次不用手动配置管理员或故障控制凭证。

先看下面的调用代码，再看“节点端如何注册”。取消、核对、版本切换及手动部署放在后文，按需阅读。

调用端只安装 `@dreamweaver_ai/agent/harness`，不安装目标 Agent/Capacity 实现。下面代码在调用端运行，**需要协调服务、执行节点已启动，且已采用 Capacity 默认版本**。`state.ts` 是本示例的完整小型辅助函数，见[实现](caller/state.ts)；它负责校验环境、先保存原请求身份、有期限地查询结果。

```ts
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { required, request, saveRunID, waitForRun } from "./state.js";

const session = await connectHarness({
  endpoint: required("HARNESS_ENDPOINT"),
  tokenProvider: () => required("HARNESS_TOKEN"),
});
try {
  const saved = request(session, "normal", "  hello harness  ");
  const receipt = await session.client.submit(saved, { timeoutMs: 5000 });
  saveRunID(session, "normal", saved.requestKey, receipt.runID);
  const result = await waitForRun(session, saved.requestKey, receipt.runID);
  console.log(result.state, result.run?.outcome);
} finally {
  await session.close();
}
```

保存为隔离调用项目中的 `quickstart.ts` 即可编译运行；现成入口是 [caller/normal.ts](caller/normal.ts)。`receipt` 只表示持久接管；只有查询到 `completed` 且 `outcome.kind === "succeeded"` 才表示业务成功。超时或断连后原请求仍在 `T21_JOURNAL`，使用 [recover.ts](caller/recover.ts) 查询，不能更换 requestKey 创建替代任务。

`"normal"` 是本地请求记录的名称：相同名称和内容会复用原 requestKey；修改输入或配置但沿用名称会报错。要提交新任务，应明确使用新名称，例如 `request(session, "another-task", "new text")`。恢复已有任务使用 `recover`，不需要重新构造请求。每个 journal 目录只允许一个调用进程写入；这里的文件记录不承诺断电持久性。

## 运行过程与其他示例

上述命令自动构建 SDK、`npm pack`、分别在新建的隔离 `caller/` 与 `worker/` 安装并编译、启动、执行和关闭。协调服务使用 SQLite，节点通过 SDK 连接，不共享数据库。输出中的 `directory` 是本次 `package/.artifacts/t21-*` 目录；保留构建日志、查询结果、原请求身份和独立效果日志。每次运行创建新目录，不覆盖上次结果，不需要付费模型或第三方服务。

继续按相同方式运行其余路径，或一次执行全部代表场景：

```powershell
node examples/t21/scripts/demo.mjs uncertain
node examples/t21/scripts/demo.mjs cancel
node examples/t21/scripts/demo.mjs versions
node examples/t21/scripts/demo.mjs all
```

这些是本地接入验收，没有执行全量测试。`all` 会按正常 → 响应不确定 → 取消/核对 → 版本切换运行。故障控制和断言位于 [scripts/acceptance.ts](scripts/acceptance.ts)，普通调用代码不包含故障注入。

## 节点端如何注册

节点端安装同一 SDK；与调用端分别构建。完整可运行入口为 [worker/main.ts](worker/main.ts)，最小装配关系如下（这里使用完整定义，函数没有通过网络传送）：

```ts
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { textAgent } from "./agent.js";
import { effectBinding, textCapacity, textPolicy } from "./capacity.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
const worker = await connectHarness({
  endpoint: required("HARNESS_ENDPOINT"),
  tokenProvider: () => required("HARNESS_WORKER_TOKEN"),
});
try {
  const node = worker.createNode({
    nodeID: "t21-worker", concurrency: { runs: 2, actions: 2 },
    policies: [{ ref: textPolicy.ref, config: {} }],
  });
  const binding = effectBinding(required("EFFECT_ENDPOINT"), required("EFFECT_WORKER_TOKEN"));
  node.registerAgent(textAgent);
  node.registerPolicy(textPolicy);
  node.registerCapacity(textCapacity("1"), binding);
  node.registerCapacity(textCapacity("2"), binding);
  await node.start();
  await new Promise<void>(resolve => process.once("SIGINT", resolve));
  await node.stop({ mode: "drain", timeoutMs: 5000 });
} finally {
  await worker.close();
}
```

| 接入位置 | 代码与职责 |
| --- | --- |
| 调用端 | [normal.ts](caller/normal.ts)：连接、保存请求、submit、查询 Run/Action；不导入 worker、不取得 worker 凭证 |
| Agent | [agent.ts](worker/agent.ts)：首次 dispatch，保存 `{actionKey:"process"}`，等待已提交 Fact；超时返回明确失败 |
| Capacity | [capacity.ts](worker/capacity.ts)：两个固定版本，同一输入输出契约，分别用正则和字符映射把 ASCII a–z 转为大写；外部 I/O 只在 execute/reconcile 中发生 |
| Policy | [capacity.ts](worker/capacity.ts)：纯 trim 改写，最终授权拒绝 `private:` 前缀及非许可目标；首尾空格不能绕过授权 |
| Binding | [capacity.ts](worker/capacity.ts)：`create` 注入服务客户端和宿主凭证，`dispose` 关闭该回合资源；不使用全局客户端 |
| 协调部署 | [coordinator.mjs](host/coordinator.mjs)：仓库内可信部署入口，装配认证和 `startCoordinator`，有意使用私有构建入口；不属于公共 SDK |
| 独立效果服务 | [effects.mjs](host/effects.mjs)：按 Action ID 去重并保存真实处理回执，审计查询独立于 Harness；故障模式仅供示例验收 |

业务值是纯字符串，例如 `HELLO HARNESS`。持久指标放在 `ActionView.latestObservation.measurements` 和 `getHistory` 的各次 `action.observed` 中；`text.characters`、`provider.lookups`、`operator.receipt_checks` 分别属于 execute、核对、人工补录回合，不能把多次核对随意相加当计费总量。`onProgress` / `onMetric` 仅是可丢失的实时观察，写入 `worker.log`，不能代替提交或持久指标。未上报的指标是未知，不是零。

## 四条路径的操作与预期

**A，正常完成：`demo.mjs normal`。** 新域中两个版本注册后默认指针仍为 `null/revision=0`；验收入口使用独立 admin 凭证、明确的本地基线依据采用 v1，然后运行普通调用。查询中可看到原始输入、trim 后输入、固定 Ref、检查点、Attempt、结果、独立指标和关联历史。改写后越权的请求会阻塞为 `FORBIDDEN`，独立服务收件数不增加。还检查非法输入和普通调用方不能执行管理采用。

**B，提交响应不确定：`demo.mjs uncertain`。** 调用端先保存完整请求；[独立代理](host/fault-proxy.mjs) 转发原 submit，收到成功回执后仅丢弃一次响应。SDK 返回 `TRANSPORT_UNCERTAIN/uncertain`。重新连接后用原键 `getCommand`、`getRunByRequestKey` 找到同一 Run；同键同内容重投仍是原回执，不同内容为 `REQUEST_CONFLICT/rejected`。见 [recover.ts](caller/recover.ts)：`null` 或 `pending` 不证明未提交；有限查询后可同键同内容重投，再次不确定仍保留原身份。不要把本地等待超时、`CallOptions.signal` 中止请求和 `requestCancel` 取消 Run 混为一谈。

**C，取消与核对：`demo.mjs cancel`。** 两个必要代表场景：

1. 独立服务已保存效果但丢弃响应，并暂时隐藏普通查询回执。Action 阻塞为 `RECONCILIATION_REQUIRED`；admin `recheckAction` 的只核对 Attempt 返回 `RECEIPT_NOT_VISIBLE`，不再次 execute。随后 [admin.ts](caller/admin.ts) 用独立审计凭证取得原 Action/版本/输入匹配的真实回执，再调用 `resolveAction.settle`。原 Run 得到真实结果；原键重放补录不增加观察或指标。
2. 效果服务先扣住旧请求；调用端本地超时/停止等待均不取消 Run。明确 `requestCancel` 并查询到 Run cancelled 后，才释放该旧请求产生效果并丢弃回执。再次只核对发现确定外部成功，追加观察和指标；Run/Action 仍 cancelled，`acceptedAsOutcome=false`。取消受理没有物理撤销外部请求。

取消后的旧 Attempt 不一定有 `finishedAt`。若有效处理回合尚未结束，recheck 会返回 `STATE_CONFLICT/rejected`；验收脚本有期限地退避等待，并且只在确定拒绝后用新键发起下一条管理命令。不确定时仍核对原键，不能换键绕过。

管理代码的完整实现在 [admin.ts](caller/admin.ts)，每个管理变更也先保存自己的 requestKey、revision 与完整依据。`recheckAction` 只查询效果，不授权执行；`allow_retry` 是另一项管理裁定，需要能排除旧请求迟到生效的安全依据，本示例不授予它。查不到回执、AbortError、取消或说明文字都不能作为安全重试证明；不要手填 succeeded 跳过核验。

重复采用版本或补录时，辅助函数先读取本地原命令、查询 `getCommand`，再用原请求取得类型化回执，不重新查询版本指针或访问外部审计服务。补录复用原 revision 和原证据；若要更改目标、版本或采用依据，需要使用新名称明确创建另一条命令。确定拒绝的原命令不会自动变成新操作。

**D，采用与回退：`demo.mjs versions`。** 保留一个已经固定 v1 的在途 Action，用显式 `config.capacityVersion="2"` 的调用验证候选 v2，再把实际 probe Run 和独立回执 ID 作为依据采用 v2。新默认调用固定 v2，旧 Action 仍完成于 v1。回退通过带依据再次 adopt v1，之后新调用固定 v1，v2 已产生的外部回执仍存在。固定版本优先于默认指针；原在途 Action、继续点和检查点不会被迁移。注册 ≠ 采用，回退 ≠ 撤销效果。

## 自行控制构建、启动和停止

自动模式在内存生成随机凭证，用环境变量分别注入各进程，停止后不保存。需要长时间保留服务并手动调用时，可使用以下独立命令。**每个目录同时只有一个调用进程写 journal。**

```powershell
# 先只构建/打包/安装/编译；此目标目录必须尚不存在。
node examples/t21/scripts/demo.mjs prepare .artifacts/t21-manual

# 在启动终端配置下文列出的 7 项凭证环境变量，再前台启动。
node examples/t21/scripts/demo.mjs start .artifacts/t21-manual

# 另一个终端使用同一套宿主凭证配置，运行选定验收场景。
node examples/t21/scripts/demo.mjs run .artifacts/t21-manual normal

# 无需凭证，向本次启动器发停止通知；也可在启动终端按 Ctrl+C。
node examples/t21/scripts/demo.mjs stop .artifacts/t21-manual

# 服务已停止、证据不再需要时，清理本次目录。
node examples/t21/scripts/demo.mjs clean .artifacts/t21-manual
```

手动模式由宿主配置：`HARNESS_TOKEN`（client）、`HARNESS_WORKER_TOKEN`（worker）、`HARNESS_ADMIN_TOKEN`（admin）、`HARNESS_OUTSIDER_TOKEN`（权限负例）、`EFFECT_WORKER_TOKEN`（服务操作/普通核验）、`EFFECT_AUDIT_TOKEN`（独立审计）、`T21_CONTROL_TOKEN`（仅故障控制）。每项使用不同随机值；例如在**自己的宿主环境**用 `[Guid]::NewGuid().ToString()` 生成，再通过进程环境注入。不要提交或打印凭证。正常业务调用仅需 client 凭证；验收入口额外使用管理员、审计和负例凭证。

每条故障验收命令在新 prepare 的目录执行一次；要重复整套验收，重新 prepare 或使用自动模式的新目录。重复查询既有业务请用 `recover`，不要再次武装故障。自动模式也接受第二个参数指定一个尚不存在的目录，例如 `node examples/t21/scripts/demo.mjs all .artifacts/t21-my-run`。

`start` 打印并保存不含凭证的 `running.json`。如只运行纯调用入口，在另一个终端配置其中的 `HARNESS_ENDPOINT`、client `HARNESS_TOKEN`，并把 `T21_JOURNAL` 指向该隔离目录下的 `journal/`：

```powershell
# 在 prepare 输出的 caller/ 中；服务和默认版本已由 run normal 准备好。
npm start
# 新进程可使用相同 T21_JOURNAL 找回原 normal 请求。
npm run recover -- normal
```

节点实际只收到自己的 Harness/效果服务凭证；纯 `normal.ts` 不需要 admin 或效果服务凭证。`admin.ts` 从环境取得单独管理和审计凭证。HostPolicy/Action config、继续点、检查点、journal、日志和报告均不放凭证。隔离安装后的 caller 目录没有 worker 源码；二者只从包名导入公开类型与函数，没有 paths 或私有深层导入。

主机与端口可配置：`T21_HOST`（默认 `127.0.0.1`）、`T21_COORDINATOR_PORT`、`T21_EFFECT_PORT`、`T21_PROXY_PORT`（默认 0，由系统选择空闲端口）。源码与隔离目录均按脚本位置解析，不依赖开发机绝对路径。启动器只停止自己持有的 worker 子进程与服务；`clean` 校验专属标记且只递归删除本项目 `.artifacts/` 内的本次目录，不枚举或终止其他任务进程。运行中不支持直接删除目录。

## 等待、证据与限制

[waitForRun](caller/state.ts) 默认总等待 20 秒，以 100ms 起步、指数退避至最大 800ms；查询也有调用期限。完成、Run/Action 阻塞、本地超时、中止、连接不确定分别返回解释和原 requestKey/runID。阻塞时检查 `run.blocked` 与 `actions[].blocked`；本地停止等待不隐式提交取消。`recover.ts` 的查询/重投同样有有限调用期限；失败仍保留原请求。辅助函数是本示例代码，不增加 SDK 的 wait/invoke 承诺。

查询到 Run 已完成或 Run 自身阻塞时立即返回，不再等待附加 Action 明细。返回的 `actions` 只表示等待期间已经读取的记录，可能为空或较旧；需要最新明细时显式调用 `actions(session, runID)`。明细查询失败不改变已经取得的 Run 终态。普通调用和 `recover` CLI 只有取得业务成功结果才以退出码 0 结束，其他等待结果返回非零退出码。

本次输出目录包含 `build.log`、`worker.log`、场景 `.log/.json`、`journal/*.json`、`effects.jsonl`、`faults.jsonl`（若有响应丢失）、`processes.json`。效果记录完全由独立服务产生；业务判断只用公开查询，不读写 Harness 数据库。凭证不会写入这些产物。验收记录见 [T21 报告](../../doc/v1/reports/t21-2026-11-03.md)。

请求记录、管理重放和等待辅助函数的优化及本轮验证见 [2026-11-05 复核](../../doc/v1/reports/t21-optimization-2026-11-05.md)。需要单独复核这三个边界时，在 prepare 输出的隔离 caller 目录执行 `node --test dist/scripts/caller.test.js`；这些断言位于 scripts，不混入业务入口。

仅承诺此确定性文本示例的本地接入路径。单协调服务、依赖原生 Node.js 对象的限制仍在；效果服务不是生产服务，不提供真实身份签发或效果补偿。跨机器使用须另行配置 TLS/受控隧道。本示例不验证强杀/断电（T22）、双机/网络矩阵（T23）或运维交付（T24），也不实现自动优化、记忆、上下文工程或新 Agent 便捷 API。

协议细节：[连接/装配](../../doc/v1/CONTRACT.md#3连接装配与节点生命周期)、[请求身份与丢失响应](../../doc/v1/CONTRACT.md#4请求身份接管与命令回执)、[取消与受控核对](../../doc/v1/CONTRACT.md#9取消与受控核对)、[版本选择](../../doc/v1/CONTRACT.md#10版本采用与回退)、[部署设计](../../doc/v1/DESIGN.md#D12)。
