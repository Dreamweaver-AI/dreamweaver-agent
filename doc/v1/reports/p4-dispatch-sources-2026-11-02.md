# P4 dispatch 来源与恢复记录去重

日期：2026-11-02。继续修改 `package` 当前工作区，HEAD 基线为 `e0a9a49`，包含此前未提交的 P4 改造。未提交、未推送，公开 SDK 类型及 Core 源码未改。

## 复现

8 个动作、每个输入约 3 KB，使用 128 KiB 的持久化整段编码测试上限，Run 在 finalize 停住：`core.suspend` 报 `Whole JSON encoding exceeds the test-only limit`。单个动作输入并未超限，问题是原恢复请求反复嵌入整批决策、每个校验 payload、完整 Action/子 Run 初始快照。见 [失败日志](p4-dispatch-red-2026-11-02.txt)。

第二条定向断言确认：每个准备作业仍带着整批 decision，见 [准备上下文失败日志](p4-dispatch-payload-red-2026-11-02.txt)。这使批量校验的存储开销随动作数重复放大。

## 修复

1. **dispatch 报告与候选共用来源。** 将已有 `driver-conclusion-ref-v1` 扩展到大 dispatch 报告；报告、候选及候选回执引用同一已接管内容。沿用原 Driver 的租约、分配、原子发布和暂存回收，不引入新的独立接管边界。
2. **准备上下文只绑定本作业所需原始请求。** 大 decision 的上下文改存 `dispatch-originals-v1`，包含 frame、决策摘要、原始 Action 键/摘要。协调端先从实际候选核验原始请求，节点检查绑定及最终 prepared 输入、版本和策略。原受认证 assignment 仍是必要条件，摘要不是权限凭证。原始完整 decision 不再复制到每个校验作业；旧完整上下文继续兼容核验。匹配准入作业先按原始 key 筛选，避免为每个候选反复计算整批摘要。
3. **Core dispatch 恢复请求复用已保留的证据。** `core-dispatch-ref-v1` 引用候选、原准备轮次/代次的 original/resolved 以及 accepted 校验作业，保存字节长度与摘要。Action 和子 Run 的初始化控制字段仍冻结，重复的请求/输入/config 从原来源还原。读回先核验原 core.suspend 回执，再恢复原请求，交由既有 Core/租约/取消/预算/子 Run/事实校验。Core 回调中没有新增暂存或独立提交。
4. **私有节点能力门禁同步。** 当前能力为 `fragment-2-report-finalize-3-validation-ref-1-driver-ref-1-dispatch-bind-1`。不能理解新准备上下文的节点在注册/领取前被拒绝。小值和旧持久记录保留原表示，不声称任意旧 SDK 二进制可以透明混部。

## 定向验证

未执行完整 `npm run check`、压力矩阵、双机或断电验收。

- **构建及类型检查通过**：`npm run typecheck`，见 [日志](p4-dispatch-typecheck-2026-11-02.txt)。
- **主链路 4/4**：正常提交、COMMIT 之前抛错、COMMIT 已完成但确认丢失、准备完成后协调端重启。每个场景均包含 4 个 Capacity 动作、4 个子 Run、8 次 Hook 改写及最终授权；Run 正常完成，回调计数未重复，历史保持原生决策，最终重启后可查询。准备后重启复用原 Driver、候选与 Hook 结果；读取被篡改的校验来源被拒绝。见 [日志](p4-dispatch-final-2026-11-02.txt)。
- **兼容回归 6/6**：原子回滚后的成批派发、准备作业换代、默认版本变化后的重新校验、旧节点协议拒绝，以及根/多轮父 Run 完成确认丢失。见 [日志](p4-dispatch-compatibility-2026-11-02.txt)。

在该 8 动作场景中，恢复请求为 **12,688 字节**，单个 admission payload 最大 **10,321 字节**。Driver report 与 candidate 为同一小引用，均低于 4 KiB。测试编码上限仅作用于 SQLite 提交，不限制合法网络帧，也不是 Node/SQLite 极限容量验收。

本轮执行次数由测试节点回调记录，不是独立外部提供方效果日志；COMMIT 故障为受控注入，重启为协调服务关闭/重开，不将其称作断电、强杀外部效果或双机验收。

## 剩余边界

- dispatch 准备表的 original/rewritten/resolved 数组仍为整列 JSON；各 Action 的原始和固定请求、部分输入/config/继续点、人工核对及其他命令数据尚未全部引用化。
- 大初始 wake、rootAfter 或其他没有可替代已保留来源的控制数据仍可能放大交接记录。本轮只移除了能从既有候选/准备/校验来源可靠还原的重复字段。
- 规范化、对象复制及部分来源读取仍同步，未证明极端对象、慢磁盘或长期竞争下的续租延迟上界。原生 JSON 继续受宿主单字符串及内存限制。
- v4 生产装配仍关闭；T17/T20/P4 尚未整体结项，不用本轮 10 项回归替代完整阶段验收。
