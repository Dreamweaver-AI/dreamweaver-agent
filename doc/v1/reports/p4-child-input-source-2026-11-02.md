# P4：子 Run 复用父 Action 输入

本轮在现有未提交工作区上完成子 Run 的大 input/config 引用路径；未提交或推送。父 Action 分块基础见 [上一轮记录](p4-fixed-action-request-2026-11-02.md)。

## 修改范围

- 子 Run 的较大 input/config 使用私有 `parent-action-input-v1`，引用父 Action 固定请求并保留摘要，不再暂存另一份分块。创建 Run、父子链接、接管历史及父 Run 的 Core 交接仍在同一个事务完成。
- 读取核对 Action ID、父子链接、主体、根任务、固定 Agent Ref、摘要和原固定请求来源。控制查询只读取来源元数据，业务查询和 Driver 得到完整原生输入；来源标记不进入公开 SDK 返回值。
- Run 状态更新、首次和后续 frame、接管历史、Driver/finalize 领取与报告回执、取消及恢复管理回执保持引用。新的 `child-frame-assignment-v1` 仅用于协调端存储；发送节点前还原为原有 assignment。
- CAS 使用已验证的原存储快照，不把还原后的原生对象直接当成数据库原文本。Core 提交确认丢失和活动恢复均按完整输入核对原 frame 与回执。
- schema v51 增加来源外键、更新保留约束、frame/接管事件/领取回执守卫。保留旧内联读取，不批量改写已有数据或不可变历史；公开协议及 Core 源码不变。

## 有限验证

修复前，[定向复现](p4-child-input-red-2026-11-02.txt)在子 Run 刚接管时失败：快照重复内联父 Action 输入。

最终 [构建和类型检查](p4-child-input-typecheck-2026-11-02.txt)通过；[四个主场景](p4-child-input-focused-2026-11-02.txt)及 [一项既有回归](p4-child-input-compatibility-2026-11-02.txt)通过：

1. 90 KB 输入 + 20 KB 配置，子 Agent 两轮执行及 20 KB 输出；注入父 dispatch 和子 start 的 COMMIT 成功后确认丢失。使用测试 v4 开关覆盖 wait 引用与子输入引用组合。
2. 在途取消子 Run，查询取消命令、完整输入和接管历史，随后重开协调服务再查询。
3. 小输入按旧内联形状运行、完成和重开查询。
4. 活动子 Run 的首个 Driver 报告尚未接纳时重开协调服务，通过原 frame 的 Core 恢复桥继续；纯 Driver 允许重求值，工具仍只执行一次。
5. 原有 frame 领取和 Driver 报告丢 ACK 后，保持原请求身份重投。

上述大输入场景中，父 Action 输入分块清单仅一份；子 Run 快照和 frame 低于 4 KiB，接管历史低于 2 KiB，领取及选定 Core/Driver/finalize 回执低于 8 KiB。错误父 Action 来源被拒绝。仅存储提交阶段设置 128 KiB 单项编码测试限制，不降低公开业务限额。

首次合并定向运行出现两个“等待子 Run 接管”超时，保留 [中间日志](p4-child-input-intermediate-2026-11-02.txt)。后续单独核查及最终同组运行通过，未延长等待或租约来绕过失败；本轮没有证据确认这次波动的根因，不能宣称已消除所有时序波动。

未执行全量测试、压力矩阵、双机或断电验收。服务关闭重开不等于强杀进程；工具次数来自测试回调计数。

## 仍有边界

这次完成子 Run 输入路径，不代表 T17/T20/P4 整体完成。根 submit、继续点、检查点、独立策略/校验配置等剩余大字段仍需分别检查。原生对象构建、部分校验及恢复读取仍同步，没有证明极大输入或慢盘下的续租延迟上界。生产 v4 开关保持关闭。
