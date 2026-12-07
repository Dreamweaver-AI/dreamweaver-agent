# T23 复审优化

本轮审查正式 T23 脚本、夹具和七场景证据，未发现需要修改 Harness 运行时或公共协议的新问题。发现并修正三处验收设施缺口，未提交或推送。T24、P5 仍未结项。

## 发现和修复

1. `network-proxy.mjs` 的请求保持超时原先只销毁响应连接，却继续执行后面的 forward；close 调用 restore 也会放行未发送请求。现将释放与取消分开：超期、客户端关闭或 teardown 取消未派发请求，close 同时销毁本次上游连接。显式 release/restore 保留原故障恢复用途；不声称能撤销已经到达上游的外部效果。
2. 部署原先验证本地 bundle 目录，上传的却是旁边的 deployment.tar.gz，未证明两者内容一致；源码比较也漏掉已删除文件。现验证完整源码集合、解包文件集合、实际 archive 的成员与内容摘要，拒绝重复成员、路径越界、链接及不一致内容。上传后仍检查同一压缩包摘要。tsconfig.build.json 和 core/package.json 也纳入身份，旧清单需重新 prepare。
3. `--group types` 原先直接检查消费者，可能使用旧 dist。现先构建并复制 Core 包定义，再运行项目和消费者类型检查。

## 原有证据复核

- 修改前，归档的 123 个源码摘要全部匹配工作区。
- 七个场景均有 Windows `hz` 与 Linux `862d258a8213` 的主机/进程记录，结果 passed，cleanup.errors 为空。
- 核对七场景的两个 Run、唯一 remote link、独立请求数/效果数，以及过期与取消后的非权威观察。
- 对最终 transport 与其余场景所用两份本地部署压缩包逐文件复核：各 1070 个文件，均匹配对应 manifest。因此上述上传校验缺口没有在已归档批次中造成部署错版。

原双机报告、清单及日志未覆盖。本轮没有重新连接远端执行双机矩阵，不能把后续本机结果写成新版双机重验。

## 定向验证

| 检查 | 结果 |
| --- | --- |
| 网络代理/参数保护，以及请求保持超期与关闭不得派发 | 3/3，见 [network](t23-optimization-evidence-2026-11-05/network.txt) |
| 实际上传包一致性、旧包、重复成员、源码删除拒绝 | 1/1，见 [deployment](t23-optimization-evidence-2026-11-05/deployment.txt) |
| 正式 SDK 本机合并冒烟：隔离安装、接管丢响应、报告重投、客户端伪造拒绝 | 通过，请求/效果 1/1，见 [smoke](t23-optimization-evidence-2026-11-05/smoke.json) |
| 本次实际冒烟压缩包验证 | 通过，见 [archive](t23-optimization-evidence-2026-11-05/archive.txt) |
| 构建、项目和消费者类型检查 | 通过，见 [build](t23-optimization-evidence-2026-11-05/build.txt)、[types](t23-optimization-evidence-2026-11-05/types.txt) |

完整本机产物位于 `package/.artifacts/t23-review-smoke-2026-11-05/`；对应清理记录见 [cleanup](t23-optimization-evidence-2026-11-05/cleanup.json)。没有运行全量 Harness/Core、压力测试或重复双机矩阵。

首次离线调用上传包校验时，使用相对路径 import 暴露了 `sources()` 对 `__file__` 的绝对路径假定，导致 ValueError；已统一 resolve，随后真实冒烟包校验通过，未重新运行业务矩阵。本轮修改摘要见 [源码哈希](t23-optimization-evidence-2026-11-05/source-hashes.json)。
