# Harness v1 T03 复审修复记录

日期：2026-10-26。实现提交：`0d64b509b7bddea79581916e8a6ef53bcc06afa0`。分支：`feat/harness-v1-p0-t01-t02-20261026`。本记录补充 [T03 原验收](t03-2026-10-26.md)，只关闭本轮三项复审缺陷，不推进 T04。

## 修复及验证

| 缺陷 | 修复 | 实际判据 |
| --- | --- | --- |
| P1 接管后旧端点仍使用旧凭证查询 | 宿主向 RPC 注入当前协调权检查；在请求校验后、二次认证前检查，握手和只读成功响应返回前再检查 | 新协调者撤销 Alice 凭证并写入新记录后，新端点拒绝该凭证，旧端点 getRun/getInfo/新握手均 EXECUTION_FENCED/rejected；新协调者与只读 observer 正常读取。半个请求体尚未到达、异步只读 handler 尚未返回时接管，也不能越过门禁 |
| P2 失败启动使原协调者失权 | 先复制并纯校验配置；存储 deferred 打开，监听 ready 后才单次 claimAuthority；激活前门禁拒绝业务访问 | 非法 limits/host/port/auth 及端口占用均不增加原 epoch，原连接仍可提交；prepared listener 在 claim 前拒绝握手，claim 后同端点可用；claim 失败关闭监听，端口可重新绑定 |
| P2 可变 CallOptions 导致监听残留 | 每次调用固定 signal/timeout 快照；注册、检查和移除监听使用同一 signal | options.signal 从 A 换成 B 或 undefined 后，成功、确定拒绝、断连及关闭均将 A 的 abort 监听归零；凭证尚未返回时取消/关闭不发送业务请求；发送前后错误分类保持原规则 |

门禁不在结果返回后把已经提交的变更改成 rejected。新增独立传输测试确认：变更返回确定回执后，即使随后失权，也保留该回执；后续握手被隔离。这是提交确定性的传输回归，不是 T05 submit 已实现的证据。

持久层增加私有 `deferAuthority`、`claimAuthority()` 和 `assertAuthority()`；默认直接 new SQLiteStore 的立即认领行为保留。未激活连接不能提交，observer 不能认领，已认领或附加连接不能重复 claim，未确认的激活不能再次抢占。数据库 schema 仍为 v5，未新增或改写迁移。

## 复现到回归

复用了上一轮已确认的三组 loopback/临时库探针，并转为真实接缝上的回归测试。协调服务新增测试最初 5 组中 4 组失败，分别暴露非法配置/占用端口改变 epoch，以及旧端点和半请求体在接管后仍成功读取。持久层 deferred/显式激活的两项测试也在修复前失败。

原三组探针在修复后的实际结果为：

```text
signal: afterCompleted=0, afterClosed=0（原为 1、1）
failed startup: INVALID_ARGUMENT, epochBefore=2, epochAfter=2, oldWriteCode=null
takeover: oldEpoch=2, currentEpoch=3,
          newEndpointCode=UNAUTHENTICATED, oldEndpointCode=EXECUTION_FENCED
```

可提交、可重复执行的回归位于：

- [coordinator-authority.test.ts](../../../harness/test/coordinator-authority.test.ts)：8 项启动、接管、监听与响应边界测试。
- [client-cancellation.test.ts](../../../harness/test/client-cancellation.test.ts)：14 项调用选项与监听清理测试。
- [persistence.test.ts](../../../harness/test/persistence.test.ts)：新增 3 项 deferred/单次激活/激活确认丢失测试。

## 实际验收

工作目录为独立 `package/`。环境：Windows x64、Node.js 24.17.0、SQLite 3.53.0。运行 `npm run check`，退出码 0；包含构建、源码/测试与独立消费者类型检查、Harness 测试和 Core 回归。

| 范围 | 通过 / 总数 |
| --- | --- |
| 原 T03 连接与查询 | 10 / 10 |
| 新协调服务启动及接管 | 8 / 8 |
| 新 SDK signal/timeout 清理 | 14 / 14 |
| Persistence | 26 / 26 |
| 架构与公开契约 | 23 / 23 |
| 真实协调进程崩溃及竞争 | 4 / 4 |
| 独立效果及控制夹具 | 9 / 9 |
| Harness 合计 | 94 / 94 |
| Core 回归 | 76 / 76 |

全部 0 失败、0 跳过。另执行 git diff --check，通过。原复现探针重新运行后缺陷不再出现，未保留生产调试开关；临时探针位于忽略的 `.artifacts/`。

## 边界

“配置/监听失败不抢占”不表示启动完全没有数据库写入：deferred 打开仍可能建库或迁移，不兼容升级前须停止旧二进制。

若最终 claim 已在数据库提交，但返回确认时异常，epoch 可能已经增加；此时返回 uncertain，关闭未发布的监听及连接，不回退代次、不复活旧权威。定向故障测试在真实更新后注入确认丢失，确认连接冻结、epoch 保持增加，下一次恢复只向更大代次前进。

本轮隔离的是旧协调者对外提供业务读取的资格，并未物理终止旧进程或已发出的外部效果。observer 的内部读取仍允许。后续 Engine 的停派发、Core unknown 恢复和效果核验仍按原任务推进；没有新增双机、掉电或无停机高可用验收，也未改变公开 RPC 协议。
