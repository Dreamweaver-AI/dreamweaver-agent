# Harness v1 启动与运维

适用于当前 private SDK 0.1.0、正式 schema **56**、公开逻辑协议 `harness/1`。公共契约仍是 v0.5 讨论稿；本手册记录实际实现，不构成发布或冻结。验收范围见 [ACCEPTANCE](ACCEPTANCE.md)，本轮实测见 [T24](reports/t24-2026-11-05.md)。以下命令从 **`C:\Dev\dreamWeaver\package`** 执行；操作路径均应替换为自己核实的绝对路径。工具不提交、发布、删除原库或终止其他进程。

## 最短接入与环境

```powershell
npm ci --workspaces=false
node examples/t21/scripts/demo.mjs normal
```

这是一次性新目录中的完整示例，自动构建、打包、隔离安装、启动、得到 `HELLO HARNESS` 并关闭；需要 Node **24.x**、npm、依赖源和本机回环 TCP。当前有限验证为 Windows x64/Node 24.17.0/SQLite 3.53.0；T23 另有 Linux x64 同 Node 版本实证。生产依赖使用内置 `node:sqlite`，不要将其他 Node 主版本或共享网络文件系统视为已验证部署。Windows 操作不要求修改防火墙。示例路径和七项示例凭证见 [T21 README](../../examples/t21/README.md)。

正式部署先构建；不要用这一步默认触发全部测试：

```powershell
npm run build
node node_modules/typescript/bin/tsc -p tsconfig.json
node node_modules/typescript/bin/tsc -p harness/test/consumer/tsconfig.json
```

核对 `dist/harness/src/index.js`、`.d.ts`、`dist/core/src/`、`dist/core/package.json` 及包的五个公开入口 `.`、`./app`、`./model`、`./harness`、`./runtime`。发布前另行生成一个**新目录**的 `npm pack --ignore-scripts --workspaces=false --pack-destination <绝对目录>`，记录 tarball SHA-256、源码 SHA-256、HEAD＋工作区差异、Node/依赖和配置版本；解包逐项比较部署清单，运行时与节点 SDK 使用同一构建。T23 有隔离安装/实际上传包核对证据，不能拿其旧摘要代替本次新构建。消费方只安装该 tarball，从 `@dreamweaver_ai/agent/harness` 导入底层 API；不拷贝目标实现、worker 凭证或私有模块。

## 单协调服务的最小可信宿主

```powershell
$env:HARNESS_HOST_CONFIG = 'C:\Harness\host.json'
node harness/scripts/coordinator.mjs
```

先创建新的专用域目录 `C:\Harness\domain-a`，设置仅宿主可读写的目录权限。在 `C:\Harness\host.json` 保存以下**无秘密**配置；在启动进程环境或秘密管理器中另行注入不同的 `HARNESS_CLIENT_TOKEN`、`HARNESS_WORKER_TOKEN`，不要打印其值或放入命令参数：

```json
{
  "databasePath": "C:\\Harness\\domain-a\\coordinator.sqlite",
  "host": "127.0.0.1",
  "port": 4317,
  "credentials": [
    {"tokenEnv":"HARNESS_CLIENT_TOKEN","grant":{
      "principalID":"app","roles":["client"],
      "operations":["session.getInfo","client.submit","client.getRun","client.getAction","client.listActions","client.getCommand","client.getRunByRequestKey","client.requestCancel","client.getHistory"],
      "definitions":[{"kind":"agent","id":"example.agent","versions":["1"]}]
    }},
    {"tokenEnv":"HARNESS_WORKER_TOKEN","grant":{
      "principalID":"worker","roles":["worker"],"operations":[],
      "nodeIDs":["example-node"],"nodeOperations":["register","renew","claim","report","unregister"],
      "definitions":[{"kind":"agent","id":"example.agent","versions":["1"]}]
    }}
  ]
}
```

这个配置允许 README 中 `example.agent@1` 的纯完成节点；它没有管理权限或 Capacity 权限。节点使用独立 worker Session，`nodeID="example-node"`，在 start 前注册固定 Ref 和纯校验/Driver，然后 `await node.start()`；完整可复制代码见 [README 节点示例](../../README.md)。调用端只需自己的 token 和 endpoint；submit 显式使用固定 `version:"1"`，无需默认版本采用。业务 Capacity 另行登记 `CapacityDefinition` 和必须的 Binding，并显式增加原调用主体与 worker 的定义权限；Policy 也需登记和 `kind:"policy"` 授权，不能只在注册列表写名称。

有管理需要时另授 admin 主体、操作白名单、固定定义、`managedPrincipalIDs:["app"]`；版本采用还需 `domainVersion:true` 和独立操作/定义权限。管理范围不能读取别人的命令键或 cursor。避免不必要的 `"*"`。worker 证明执行者身份，不能替代原业务主体授权。认证由宿主私有 `StaticAuthentication` 装配，可原子 replace 或受控重启使更新生效；无内建身份签发服务。活动连接、凭证、模型/外部客户端仅从 Binding 注入，不进 config、继续点、checkpoint、回执或业务日志。

`coordinator.mjs` 是可信宿主脚本，深路径读取自己的构建产物；`startCoordinator`、认证、数据库工具不进入 SDK export map。它前台打印无凭证的 ready endpoint；配置失败非零退出。终端输入 `inspect` 可取得宿主恢复诊断，输入 `close` 或 Ctrl+C 正常关闭协调服务。普通 SDK 示例无需了解这些内部入口。

跨机器使用 TLS 终止或受控 SSH 隧道，协调端继续仅监听回环地址。示例隧道（SSH 身份通过宿主管理，不把口令写入参数）：

```powershell
ssh -N -L 4317:127.0.0.1:4317 <部署主机别名>
```

调用方连接本地隧道口；节点到外部提供方也应使用受认证安全连接。裸 HTTP 只适用于受控本机回环。凭证和恢复备份按敏感数据保护；库内含业务载荷及 cursor 认证材料，备份不能公开上传。

## 正常关闭与未确认工作

1. 停止调用方新增变更，保存每条未确认请求的原键、内容、绑定与 Run ID。超时、signal 中止和断连都不等于取消。
2. 节点先 `await node.stop({mode:"drain",timeoutMs:5000})`。`stopped=false` 时保留返回的 Run/Action IDs；它仍不领取并维护在途资格，可再次 drain 或收紧为 interrupt。interrupt 后不能退回 drain。
3. `await worker.close({timeoutMs:5000})`，检查合并剩余工作。close 不提交 Run 取消，不能声称不合作代码、外部请求已经停止。仅在必要时隔离本次已核实 PID/cwd/脚本的执行者，保留退出证明；不得按名称批量杀进程。
4. 记录未发送的完整报告、spool 路径和身份，然后关闭协调服务。`startCoordinator(...).close()` 幂等；宿主启动器 Ctrl+C 等待 close 完成。停止协调端本身不能停下远端节点或外部请求。

spool 为每节点目录中的 `report-spool.sqlite`（另有 WAL/SHM），排他绑定域/worker/nodeID。同库连续重启可用相同目录，原完整报告按原 Attempt 作为迟到观察发送，协调端持久确认后移除。逻辑 `maxBytes` 不限制物理 SQLite/WAL/磁盘占用；首次持久保存前退出不能从目录找回报告。盘满时保留现场和仍在内存的报告，不删库/清空 spool 冒充恢复。未知效果使用独立提供方回执、真实幂等或资源核验；没有依据就隔离。取消终态的默认扫描不自动核对，显式 recheck-only/settle 按原管理权限和 revision 处理；不据 404、AbortError 或租约过期授权重执行。

## 升级（受控停机）

当前迁移目标为 schema **56**。`migrations.ts` 实现空库初始化及完整、校验和吻合的正式 schema **1–55** 逐级追加升级；不是原型库导入器。T24 本轮实际执行 **55→56**，更早迁移证据见 P0/T20/P4；不声称本轮重测每个来源。比 56 新、迁移记录不连续/校验和不同、缺对象或未知原型 schema 会拒绝启动。数据损坏也不能靠改 user_version 修复。

顺序：停止调用接管 → 停止/隔离旧节点和外部在途路径 → 关闭旧协调 binary、核实退出/不可迟交 → 按下节保存一致备份及备份外审计记录 → 升级协调端并完成迁移/激活 → 部署同构建 SDK → 用新 SDK 升级并重新装配固定定义/策略节点 → 核对旧报告与未决身份后恢复调用。SDK 部署到节点的动作先于其启动，业务调用端在协调端及所需节点就绪后恢复；不要滚动混用未知旧协议的节点。

当前正式通道为公开 `harness/1`、公开 v2 响应分片及普通私有 `/v1/node`/v2 canonical 请求分片。私有节点能力必须与 `message/node-protocol-version.ts` 的完整标识一致：

```text
fragment-2-report-finalize-3-validation-ref-1-driver-ref-1-dispatch-bind-2-submit-input-1-continuation-1-checkpoint-1-policy-source-1-command-source-1
```

不提供该标识的旧节点会在 register/claim 前明确拒绝，不是按 npm 版本字符串推测兼容。旧内联持久数据及旧公开 JSON 读取兼容，与旧 Harness 节点二进制混部是两回事。生产 **v4 关闭**，仅显式 testOnly 装配可用，不在升级中开启。原生 Json/单个字符串仍受 JS/Node 可表示范围和内存约束；`MAX_STRING_LENGTH` 是 UTF-16 代码单元，不是字节预算。各 `*Bytes` 仍按契约分别计量，不宣称无限物化能力。

启动先纯配置校验，再 deferred 打开/迁移，监听成功后单次 claim。**配置或监听失败不夺权**；deferred 仍可能建库、执行 DDL/数据迁移，不能描述成完全不写库。旧 v4 迁移曾规范化 history 身份；后续迁移包括表/索引/约束、控制行与兼容回填，具体以不可变迁移源码为准。claim 确认丢失时可能已经增加 epoch，绝不回退代次。激活未就绪是传输暂不可用；真正失权仍 fencing。

失败时保持调用/旧节点隔离，保留库、WAL、迁移记录、构建摘要和宿主诊断。新 binary 明确拒绝则停止；不要让旧 binary 写已升级库，不承诺降级、热升级或通过恢复旧备份透明续跑。需要回到备份时只能走下面的 B 离线恢复流程。

## 一致备份：先核对资源，再保存

| 资源 | 存放/备份方式 | 不包含或缺失的后果 |
| --- | --- | --- |
| 协调端权威记录 | 主库＋WAL；ValueStore manifests/chunks、投影、引用、回执、Core、facts、待办、域和 cursor 材料都在库内 | 只拷主库可能丢已确认提交；SHM 是可重建协调索引，不能代替 WAL |
| 节点完整报告 | 每节点独立 spool SQLite＋WAL；停节点后显式列出，逐库 SQLite backup | 未列出就不备份；首次保存前的报告和仅内存报告无法找回；预留不等于报告 |
| 业务内容引用及外部服务 | 由 Capacity/提供方单独快照、版本固定、审计和权限保护 | JSON 引用不保存目标内容；缺资源/回执时效果未知，不能从空白库推断未执行 |
| 宿主代码/配置/凭证 | 代码/配置另做版本清单，凭证由秘密管理器单独保管 | 不归档 token/SSH 私钥/认证头；恢复节点须重新部署原固定实现和最小权限 |

当前协调端没有数据库外的 ValueStore 内容目录。不要将原型的文件资源目录误认为正式数据库侧文件，也不要因此漏掉业务自己引用的资源。本工具不是在线增量备份系统。停机/隔离是宿主前置条件，工具无法代替宿主证明远端进程或已发请求的物理停止；一致性由 SQLite backup 保证，包括仍存在的已提交 WAL。

最短备份命令：

```powershell
node harness/scripts/domain-ops.mjs inspect --database C:\Harness\domain-a\coordinator.sqlite
node harness/scripts/domain-ops.mjs backup --database C:\Harness\domain-a\coordinator.sqlite --output C:\Harness\backups\backup-001 --isolation-record C:\Harness\isolation-001.json
```

输出父目录须存在，`backup-001` 必须不存在。先完成上述停止流程，从 inspect 获得 domainID，然后创建 `isolation-001.json`：

```json
{
  "domainID":"从原库核对的域身份",
  "at":"实际停机时间的 ISO 8601",
  "coordinatorStopped":true,
  "callersIsolated":true,
  "nodesIsolated":true,
  "inFlightIDs":["仍待核对的原 Run 或 Action ID"],
  "spoolPaths":["C:\\Harness\\node-a\\report-spool.sqlite"]
}
```

没有在途或 spool 时用空数组，不伪造停机声明。此记录是**受信任宿主声明**，不是程序探测了所有远端状态；另保留进程退出/网络隔离和外部在途证据。禁止放凭证或业务秘密。工具校验域、参数及明确条件，SQLite backup 后进行 integrity_check/foreign_key_check、核对前后域/epoch/history 高水位，逐库备份已列 spool；域不符或不支持的扩展 spool 身份会失败，原目录保留以单独审计。

`manifest.json` 保存 domainID、schema、SDK 版本、基础提交＋实际源码摘要、时间、一致性条件、原绝对路径、history 高水位、必需文件及大小/SHA-256、排除项。必需文件为 manifest、isolation、coordinator.sqlite 和清单中的每个 spool；目标文件是完整 SQLite backup，恢复时无需另外拼接原 WAL。将 manifest 摘要及备份 ID 另存于备份目录以外的可信审计位置；它用于发现替换/错备份，不是自动解决回退的算法。保留调用方已确认回执日志、部署/隔离时间线和独立提供方请求/回执，不让这些资料随权威库一起回退。

## 三种恢复必须分开

**A．同库进程重启，历史连续。** 使用原数据库、WAL、域与固定定义，确认唯一协调实例和旧事务已结束。正常启动由 epoch 隔离旧提交，按原 Run/Action/Attempt/frame、操作回执和外部证据恢复。T22/T23 为真实强杀/网络下的证据；T24 没有重跑它们。重启不增加旧租约宽限，完整报告可按原来源迟到回放。

**B．备份可能遗漏已确认提交。** 即使无法确认是否回退，也先走此入口：

```powershell
node harness/scripts/domain-ops.mjs restore --backup C:\Harness\backups\backup-001 --output C:\Harness\audit\restore-001
node harness/scripts/domain-ops.mjs inspect --database C:\Harness\audit\restore-001\coordinator.sqlite
```

先隔离原调用路径、原/替代节点、外部在途路径与恢复目录，停止旧执行者的新领取；不能只换 endpoint 或 domainID。输出父目录存在、恢复目录必须新建。恢复工具校验清单及摘要，在数据库出现前同步写入 `coordinator.sqlite.restore-quarantine.json`，然后复制不可覆盖的快照。所有正常可写 SQLiteStore（默认、deferred、同协调附加连接）及 startCoordinator 均在**打开/迁移/认领/监听/调度之前拒绝**；只读 inspect 可用。中途失败保留目录和标记，不能自动改走正常启动。

这是一条可验证的离线核对路线，没有激活/force/删除标记的选项。缺执行意图、结果、命令或某个 Run，均不能证明未执行；备份后完全消失的任务也要通过调用方日志和外部事实找回。T24 实测故意在备份后产生独立效果，旧快照仍为 accepted/executionCount=0，但启动被门禁拒绝，并非“短时间没看到请求”。

对比原库（若可用）、调用方确认记录、高水位/部署日志和提供方事实；无法证明安全的任务继续隔离。v1 不提供将该回退副本自动提升为可调度域的流程，也不提供跨回退原子合并。要恢复原域业务，需先另行制定并验证完整历史重建/核对方案；不要清幂等表、补一条说明或删除标记后开机。可信文件系统管理员可以绕过工具或去掉标记，这超出门禁信任边界。**仅一份回退数据库无法检测所有回退**；epoch 同样可能回退，不能作全局历史证明。

**C．明确创建新协调域（重置）。**

```powershell
node harness/scripts/domain-ops.mjs reset --previous C:\Harness\domain-a\coordinator.sqlite --output C:\Harness\domain-b
```

工具只读原域，在新目录创建全新 schema/domainID，保存新旧域关系和源码版本；无递归删除，不复制命令、spool、任务或报告。保留原库和审计资料，显式切换宿主配置、endpoint、凭证/授权与调用方 Session，重新登记定义与采用需要的默认版本。旧 Session/绑定/节点消息被 SESSION_MISMATCH 拒绝；旧 spool 不能装入新域；新域没有旧 requestKey 映射，不会自动替它创建新任务。主动新建 Session 并显式提交是**新的业务请求**，须自行核对是否与旧效果冲突。旧效果与旧在途请求不会因重置被撤销。

## 定位故障和观察增长

| 现象 | 先检查与处理 |
| --- | --- |
| 启动不就绪/连接不确定 | 监听端口、TLS/隧道、认证配置和构建版本；未激活只传输暂不可用，保留原请求键；配置/监听失败不夺权 |
| EXECUTION_FENCED | 核对真正的协调 epoch、节点 incarnation/lease/取消；旧 endpoint 停用，勿回退 epoch 或复活 Context |
| 库冻结/unknown | 终端 `inspect` 或私有 inspectRecovery，保存原 operationID、Run、scope、epoch；停派发、关闭旧连接并确认连续历史后受控重启，不将无回执直接当未提交 |
| 不可写/磁盘不足 | 目录权限、剩余磁盘、文件系统/SQLite 锁、WAL 和各 spool 占用；逻辑 quota 不保证物理空间。先停止新增接管，恢复磁盘/权限并保留现场，未确认写入不返回成功 |
| 版本缺失/准备超期 | getRun/getAction/getCommand/history、原 round/deadline、固定 Ref/policy 与在线位置；装回原定义后，frame 超期需显式 resume，同 rejected 原键不复活 |
| 只读查询发生正常并发修改 | 当前 Run/Action 在异步还原后 revision 改变返回 TRANSPORT_UNCERTAIN，可重查原只读请求；真正源/身份损坏仍明确拒绝，不能自动“修正”原记录 |
| 受控恢复被拒绝 | inspect 查看 quarantined，核对 restore.json/外部审计；继续离线核对，禁止删标记或改 epoch 试启动 |

```powershell
node harness/scripts/domain-ops.mjs inspect --database C:\Harness\domain-a\coordinator.sqlite
```

inspect 不认领、不迁移、不改业务状态，输出主库/WAL/SHM 字节、Run/Action/Attempt/facts/history/work_items/value 表条数、逻辑值字节和待办 stage；它仍可能创建 SQLite 可重建的 SHM/读取协调文件，并非整个文件系统零写入。spool 需在节点停止后观察其主库/WAL/SHM总占用及 ready/reserved 条数。业务内容引用和外部服务占用另统计。首版幂等/恢复/历史记录保留至域重置，轮询/心跳也可增加历史；不要手工清历史来控制增长，需预留磁盘并记录变化率。

本轮仅 8 个成功任务（1×70,000 B、7×1,024 B）加 1 个 create 失败/取消任务的有上限观察，实际数字见 [capacity.json](reports/t24-evidence-2026-11-05/capacity.json)。不推算最大吞吐、压力稳定性或巨大载荷承诺；RSS 含同进程测试协调端/节点/提供方。没有真实整机断电验收，进程强杀不等于断电，不承诺任意灾难零丢失、无停机 HA 或任意外部效果恰好一次。

复核入口为 `node harness/scripts/verify-t24.mjs all .artifacts/<新的直接子目录>`。仅有限的构建/类型、运维流程和直接相关守卫；`types`、`operations`、`audit` 可单独执行。未知组、空参数、相对运维路径、重复目标和校验失败均非零退出并保留现场。所有备份/恢复/重置工具只操作显式路径，不终止任何进程。

验收 runner 的每个 Node 子步骤最多运行 120 秒，Git 元数据命令最多 15 秒。步骤超时后终止该直接子进程、停止后续步骤，保留已产生的输出，并在步骤日志及 steps.json 记录 ETIMEDOUT、期限、耗时和退出信息；主摘要标记失败。超时不等于业务已取消或全部后代进程都已退出，需按本次句柄/身份检查残留并保留现场，不能直接重复整套验收。operations/all 包含一个约一秒的测试专用挂起子进程，验证超时记录。

普通 `npm test` 收集的 T24 查询竞争测试不需要 T24_OUTPUT：未指定时自动在 package/.artifacts 创建唯一目录；runner 显式传入时仍写入该轮目录，不覆盖已有子目录。
