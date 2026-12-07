# Harness v1 T04 复审修复记录

日期：2026-10-27。实现提交：`cc0bf3c48e941e8098a569486a775b43c3a9288d`。分支：`feat/harness-v1-p0-t01-t02-20261026`。本记录补充 [T04 原验收](t04-2026-10-27.md)，修复本轮两项 P2 缺陷，保留 T05 及后续任务范围。

## 修复及判据

| 缺陷 | 修复 | 本轮实际验证 |
| --- | --- | --- |
| 注册复制方法后丢失原 this，合法 class 校验器误拒输入 | 固定注册时函数引用并绑定原实现对象，Ref 继续使用既有快照；Agent、Capacity、Policy、Binding 保留的方法统一处理 | 真实 SDK/HTTP/SQLite 路径中，Agent 与 Capacity 的 input/output 四种校验均可读取原 class 私有字段并持久接纳 valid=true；注册后替换原对象方法，仍使用已捕获的函数。纯校验没有调用 advance、execute、reconcile 或依赖工厂 |
| 已公布的 maxValueBytes 未限制策略 config | SDK 在复制每份 config 后检查；协调端在原登记回执分支之后、新登记 SQL 之前检查。字节检查共用私有 canonical JSON UTF-8 helper | SDK 与绕过 SDK 的 raw 注册均拒绝上限+1 byte，返回 LIMIT_EXCEEDED/rejected；definition_catalog、node_sessions、node_definitions、history 均无新增。ASCII、中文及 JSON 转义按序列化字节计算，等于上限可以登记 |

限额按每份 policy.config 独立计数，不把 Ref、元数据或多份 config 的总和当成单值大小；完整请求仍受独立的 maxPayloadBytes 限制。配置检查与保存使用同一份副本，调用方之后修改原对象不改变登记内容。

原登记精确回执重放先于新接管大小限制：较高上限下已接管的有效会话，在同域重启降限后仍可回放相同登记请求，返回原结果，不增加记录；新的 nodeID/incarnation 必须满足当前上限。认证、定义授权、原身份与会话有效性检查保持生效。

## 验证过程与结果

复用了复审中已确认的最小场景，将断言固化为 [node-receiver.test.ts](../../../harness/test/node-receiver.test.ts) 与 [node-config-limits.test.ts](../../../harness/test/node-config-limits.test.ts)。接收者及限额测试先确认旧实现失败，再运行修复后的真实路径。没有新增生产故障开关。

工作目录：独立 `package/`。环境：Windows x64、Node.js 24.17.0、SQLite 3.53.0。执行 `npm run check`，退出码 0，包含构建、源码/测试及独立消费者类型检查、Harness 测试和 Core 回归。

| 范围 | 通过 / 总数 |
| --- | --- |
| 原有正式 Harness 回归，本轮重新执行 | 127 / 127 |
| class 接收者及 SDK 组装边界 | 2 / 2 |
| SDK/raw config 限额与降限重放 | 6 / 6 |
| Harness 合计 | 135 / 135 |
| Core 回归 | 76 / 76 |

全部 0 失败、0 跳过、0 取消。完整命令输出见 [check 日志](t04-review-fixes-2026-10-27-check.txt)。另执行 git diff --check，通过。

与原复审场景对应的当前结果：

- 读取 class 私有状态的四类合法校验均为 `{valid:true, issue:null}`，原先误记的 INVALID_ARGUMENT 不再出现。
- 原先接受的 262147-byte config 超过公布的 262144-byte 上限，现在在 SDK 组装时即被拒绝；raw 请求同样不能落库。
- 测试另用 256-byte 上限核对 256 接受、257 拒绝，并核对降到 128 后的原回执重放。

## 范围

未改变公开导出、公共 RPC、Core、数据库 schema 或既有迁移。assertJsonValueSize 只从 contract 私有入口复用，没有成为 SDK 公共函数。

方法绑定保留原实例，固定的是注册时函数和 Ref；实例内部的业务状态仍由实现者维护。Policy/Binding 及业务执行方法本轮只修正其已保留函数的绑定方式，没有提前实现对应执行路径。

本轮限额修复覆盖已经实现的节点策略登记入口。T20 的完整运行数据限制、T05 submit、业务执行与长期恢复仍按原任务推进；没有新增双机、掉电或高可用验收。历史报告保留当时提交与成绩，不用作本轮的新证据。
