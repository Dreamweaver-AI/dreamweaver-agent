# Self-Evolution

状态：已实现持久默认版本指针读取、定义目录/在线位置区分及版本采用接缝；T18 验收见 [阶段记录](../../../doc/v1/reports/t18-2026-10-29.md)。

职责依据：[DESIGN D01](../../../doc/v1/DESIGN.md#D01)。首版范围为版本演进基础接缝。

## 职责

- 管理 Agent/Capacity 的默认版本指针。
- 以 revision 条件提交采用、依据记录和回退。
- 区分新请求的默认选择与在途任务已经固定的版本。

## 内部边界

- 不改变已有 Run、Action、继续点或检查点的版本解释。
- 不修改 Harness 源码，不承担自动实验或具体策略效果评估。
- 不调度业务调用，不迁移 Core，不提交 Run/Action 终态。

## 允许依赖

- 共享 `contract` 的纯契约、JSON 和错误定义。
- `persistence` 的私有入口；不依赖 Engine、Message 或 Capacity。
- 模块互引使用私有入口，不经根公共 `index.ts`。

## 主要任务

- 读取持久定义目录及默认版本指针。
- 按权限、依据和 revision 实施版本采用与回退。
- 保留采用历史，支持后续扩展实现的可比较替换。

`index.ts` 私有入口提供默认指针及 `getDefinitionAvailability` 查询；后者分别返回持久 known 和有效在线节点，不把指针存在当成代码可用。未建立指针时按契约返回 ref=null/revision=0。采用由 Execution 的管理用例条件提交并保存依据与回执。实施及证据见 [TASKS](../../../doc/v1/TASKS.md)。
