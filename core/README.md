# Core 生命周期内核

状态：四态迁移、交接确认与内存句柄已实现；包配置、公共导出与示例尚未编写。

目标目录为 `package/core`。Core 只负责一次 Run 的运行期生命周期、执行资格与状态交接。四种状态为开始、挂起、恢复、完成。实际任务执行、持久化和跨重启恢复编排由包外的通用 Harness 负责。

## 项目结构

```text
package/core/
├─ package.json
├─ tsconfig.json
├─ README.md
├─ src/
│  ├─ index.ts             # 明确导出公共 API
│  ├─ types.ts             # 四态、执行快照、执行令牌、完成类别
│  ├─ run-core.ts          # 创建/重建句柄及生命周期方法
│  ├─ transitions.ts       # 纯状态迁移规则、令牌检查、快照校验
│  ├─ confirmation.ts      # 状态交接确认协议及返回值校验
│  └─ errors.ts            # 固定错误类别
├─ test/
│  ├─ lifecycle.test.ts    # 开始、挂起、恢复、完成
│  ├─ confirmation.test.ts # 接受、拒绝、结果不明及解决
│  ├─ concurrency.test.ts  # 并发、重入、过期令牌和迟到确认
│  ├─ restore.test.ts      # 从已有快照重建句柄及非法快照拒绝
│  └─ realSimulation/
│     ├─ scenarios.test.ts         # 审批、父子 Run 协作、取消及工具失败
│     ├─ handoff-scenarios.test.ts # 交接故障及消息到达窗口
│     ├─ process-restart.test.ts   # 强制终止后由独立进程从磁盘恢复
│     └─ fixtures/
│        ├─ scenario-harness.ts    # 测试专用共享 Harness 和可控存储
│        └─ restart-worker.ts      # 实际重启测试的独立工作进程
└─ examples/
   └─ lifecycle.ts         # 最小生命周期示例
```

以上是目标文件结构；当前已实现 `src` 中除 `index.ts` 外的五个文件、四个基础测试文件，以及 `test/realSimulation` 下的场景测试与测试辅助代码。包配置、公共导出与示例按逐项审查后的顺序创建。

全部 Core 测试可在仓库根目录运行：`node --import tsx --test package/core/test/*.test.ts package/core/test/realSimulation/*.test.ts`。

只运行真实场景测试：`node --import tsx --test package/core/test/realSimulation/*.test.ts`。

真实场景由真实 Core、测试专用共享 Harness 和固定任务脚本驱动。存储和消息经过序列化复制，故障与竞争窗口由显式 Promise 门闩控制。场景覆盖审批恢复、父子 Run 汇总、取消后的迟到结果、工具失败、交接提交故障及消息到达时序；子进程测试在确认挂起并写盘后强制终止第一进程，由独立进程读取文件恢复，通过独立追加日志核对步骤未重复。

内存事务只模拟交接协议；实际数据库事务与多进程竞争保证仍需随通用 Harness 验证。子进程恢复从已确认的 suspended 点开始，不恢复活动快照或尚未核对的未知交接。

## 文件边界

- `run-core.ts` 独占当前快照、待确认迁移和互斥控制，是唯一安装新执行状态的地方。
- `transitions.ts` 依据当前快照和动作产生候选快照，不修改运行实例、不调用外部确认函数。
- `confirmation.ts` 定义候选迁移、确认结果及结果不明时的解决协议，不维护另一份执行状态。
- `types.ts` 只定义 Core 自己的数据；不依赖 Harness、数据库或业务包。
- `errors.ts` 区分非法参数、非法快照、非法迁移、令牌失效、交接繁忙、确认被拒绝及确认结果不明。
- `index.ts` 明确列出公开导出，内部源码路径不自动成为公开 API。

Core 不承担模型、工具、Agent 装配、业务输入、检查点序列化、事件系统、请求去重或数据库读写。

## Core 快照

Core 快照保留五个字段：

| 字段 | 用途 |
| --- | --- |
| `runID` | 一次执行的身份 |
| `state` | `started`、`suspended`、`resumed`、`completed` |
| `executionToken` | 当前执行资格；挂起或完成后为空 |
| `suspendRequested` | 是否已请求在安全边界挂起 |
| `outcome` | 完成类别：`succeeded`、`failed`、`cancelled`；未完成时为空 |

快照采用判别联合表达状态约束：

- `started/resumed`：必须有执行令牌，outcome 为空，允许存在挂起请求。
- `suspended`：执行令牌为空，挂起请求已清除，outcome 为空。
- `completed`：执行令牌为空，挂起请求已清除，必须有 outcome。
- 句柄尚未开始时没有快照，以 null 表示，不增加第五种生命周期状态。

类型约束与运行时校验分别落实；TypeScript 类型不能替代对外部快照和确认结果的运行时检查。

## 生命周期及交接

四个生命周期方法为 `start`、`suspend`、`resume`、`complete`。辅助入口为 `createRunCore`、`restoreRunCore`、`getSnapshot`、`requestSuspend`、`resolveTransition`。

- `start/resume` 生成新执行令牌，外部确认成功后生效，Harness 随后才推进实际任务。
- `requestSuspend` 只设置控制请求，实际状态保持活动态；Harness 在安全点调用 `suspend` 完成生命周期交接。
- 活动态已有挂起请求时，重复 `requestSuspend` 返回快照副本，不重复确认；正在交接或结果不明时仍优先拒绝写入。
- `complete` 结束执行并撤销令牌；挂起状态只允许以 cancelled 完成。
- `restoreRunCore` 只接受 suspended/completed 快照，不自行加载持久化数据或恢复活动执行。

每次状态变化先产生隔离的候选迁移，再调用外部确认函数：

```text
产生候选迁移并锁住句柄
  → 外部确认 accepted：安装新快照并解锁
  → 外部确认 rejected：保留旧快照并解锁
  → unknown 或确认异常：保留旧快照，等待显式解决
```

确认函数由调用方提供，Core 不认识具体存储实现。候选迁移包含操作身份、动作、before 和 after；检查点及业务数据由外部通过闭包协调。

`confirmTransition` 向确认函数提供隔离副本，仅在 accepted 时正常返回；明确拒绝抛出 CONFIRMATION_REJECTED，unknown、回调异常及非法返回值均抛出 CONFIRMATION_UNKNOWN，并携带原操作 ID。`assertResolutionDecision` 只校验最终解决结果为 accepted 或 rejected，状态安装与互斥控制仍由运行句柄负责。

确认期间拒绝其他写操作，包括回调重入。未知结果只能按当前操作 ID 解决一次；判定 rejected 必须确定原操作未提交且不会迟到提交，不能仅凭暂时查不到记录判断。

`run-core.ts` 用单个内部交接标记同时维护互斥和待确认操作。写入口在读取外部参数前同步占用标记，防止 getter 重入；参数读取失败归为 INVALID_ARGUMENT 并保留 cause，不会伪装成结果不明的交接。

`getSnapshot` 及成功返回值均为隔离副本，只展示最后确认状态。确认中或结果不明时，即使旧快照仍携带令牌，也不能继续提交。`resolveTransition` 只处理结果已归类为 unknown 的操作，接受时安装原候选快照与令牌，拒绝时保留旧快照；它不再次调用确认函数。拒绝一次结果不明的 start 后，快照仍为 null。

互斥范围为单个内存句柄，不建立全局 Run 注册表。相同 Run 的多句柄、多进程协调，以及跨重启的交接核对和持久化，仍由通用 Harness 负责。

## 编写顺序

已按基础类型、错误契约、交接确认、纯迁移规则与运行句柄的顺序实现。测试覆盖合法/非法迁移、确认失败与不明结果、并发及重入、过期令牌、快照隔离和严格的外部快照校验。
