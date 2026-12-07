# HTTP 保活修复验收

日期：2026-10-29（Asia/Shanghai）。环境：Windows x64、Node.js `v24.17.0`、npm `11.13.0`。分支 `feat/harness-v1-p0-t01-t02-20261026`，基线 `498ca8d8aac36d3206bc767aec6447b1012f31e4`，实现与测试提交 `bd417913273b24fb597c6e0b95d41613dccdcb97`。

## 原因与修改

正式 RPC 服务将空闲保活期限设为 1000 ms，响应通告 `Keep-Alive: timeout=1`。Node 24 的 HTTP Agent 默认减去 1000 ms 安全缓冲，得到零后拒绝保留连接；SDK 即使启用 keepAlive，连续成功请求也会反复建连。默认并发测试中的大量短连接造成连接资源压力，已有 connect/EADDRINUSE 及失败记录保留于[此前报告](t16-noncore-recovery-2026-10-29.md)。缓冲机制参见 [Node 24 官方文档](https://nodejs.org/docs/latest-v24.x/api/http.html#new-agentoptions)。

`harness/src/message/server.ts` 将保活期限调整为 5000 ms，并注明客户端缓冲要求。该期限只管理空闲 HTTP 连接；请求超时、节点心跳和业务租约继续使用各自配置。正式测试并发数保持 2，系统网络配置及 SDK Agent 安全缓冲保持原设置。

源码 Git blob：server.ts `a6788bdca05cf9bf927ae5943a66fa15b57fdcd8`；connection.test.ts `3d868e3ff949b1163d7546cbf5fe21d3fa3638ad`。

## 回归与完整检查

新增一项正式连接回归，走公共包 `connectHarness`、真实协调服务及 SQLite。一个 Session 完成连接握手，再进行 10 轮 getInfo、成功 getRun、NOT_FOUND 拒绝，共 31 次实际服务端请求。监听器只统计请求和 TCP 连接，不改响应、保活期限或业务执行。断言每个请求只到达一次，且全部复用一个连接。

- 修复前回归失败：[红日志](http-keepalive-2026-10-29-red.txt)，实际连接数 31，期望 1。
- 修改正式服务端后回归通过：[绿日志](http-keepalive-2026-10-29-green.txt)，31 次请求复用 1 条连接。
- 正式 `npm run check` 退出 0：[完整日志](http-keepalive-2026-10-29-check.txt)。构建、项目及消费者类型检查通过；默认并发 Harness **546/546**、Core **76/76**，无失败、取消或跳过。未加载诊断统计或运行时保活覆盖脚本。

归档日志由原始 `.artifacts` 日志转换为 UTF-8，仅规范换行和行尾空白；`git diff --check` 通过。本轮实际修复并验证了连接复用失效，未将此前所有独立超时都归因于同一原因。T16 的 Core/取消控制未决、宿主诊断状态及其他待验收项仍按 TASKS 保持未结项。
