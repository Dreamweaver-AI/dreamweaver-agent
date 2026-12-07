# P4 初始等待唤醒的 Fact 来源复用

静态追踪确认：Driver 再次等待已完成 Action 时，`initialWake.facts` 会把原 outcome 重新放入 `waits.wake_json`、Core suspend 请求和等待历史。该分支此前没有使用普通 wait 唤醒的 Fact witness；多个合法值合并后仍可能形成单条大 JSON。

本轮复用原 Fact 和已提交 Core suspend 回执。超过 16 KiB 的初始唤醒保存 `initial-wait-fact-witness-v1`，固定 Run、原 frame、wait、Core operationID 及完整有序 Fact witness。`readWaitWake` 和 dispatch 恢复读者核对原等待、原 Core 提交及原 Fact 后，还原原生结果；小值和旧内联初始唤醒继续读取。没有新增存储框架、迁移、公开类型或上传协议。

初始等待历史改用已有 `referencedWaitResolutionEvents`，与同一 Core suspend 原子提交；报告/完成 frame 来源继续用原投影，其他大 Fact 复用本轮的 `wait-fact-history-v1`。恢复继续调用 `hasWaitResolutionEvents` 核对完整事件序列，不把摘要当作提交或授权证明。Core 失确认恢复比较还原后的原生 wake，避免对大 wake 再次构造完整 JSON 字符串。

[两项定向用例通过](p4-close-initial-wake-2026-11-02.txt)：正常再次等待，以及第二次 Core suspend 的 SQLite COMMIT 成功后丢确认。使用 70 KB outcome 和 Core suspend 的 64 KiB 单条完整 JSON 编码测试阈值；没有改变公开业务限额。两个场景均为三帧、一次 Capacity execute、同一 Action/Fact 身份，两次等待历史返回完整原值。初始 wait 小于 4 KiB，原 Core 请求小于 8 KiB；错配 operationID 明确失败，协调服务关闭重开后结果仍可查询。

这是同机服务重开及存储确认故障注入，execute 次数来自回调计数；没有据此声明独立提供方效果、强杀、断电、双机隔离或压力上界。该问题属于本轮 P4 实现，已在本轮处理。
