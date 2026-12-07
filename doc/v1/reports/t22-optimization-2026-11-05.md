# T22 复审优化与定向复验

本轮完成三项修正；未提交、未推送，不关闭 T23、T24 或整个 P5。仅修改 `package/`，采用小范围修复。

## 修正

1. **启动窗口不再误报失权。** `startCoordinator` 仍先绑定端口再获取协调权，避免端口冲突抢占原实例；通过私有 `isReady` 门禁，在完成激活前断开请求连接，不解析请求或暂存载荷。SDK 按传输不确定处理，节点仍遵守原单调截止时间和重连资格核验。真正的 epoch 失权检查保持不变，未添加公开错误码或重启宽限。
2. **验收入口拒绝空跑与覆盖。** `verify-t22.mjs` 在创建输出前检查分组；未知分组非零退出。以非递归 mkdir 原子占用新输出目录，已有目录一律拒绝，保留原证据。process 组包含入口保护测试，源码哈希也覆盖正式修复与脚本。
3. **取消断言等待真实领取。** 取消收尾完成后，通过测试 IPC 指定节点并设置屏障，等待其开始并完成一次 `actionAvailable=true` 的领取；断言无 assignment、无新 Attempt、无新增 reconcile。随后显式 recheck 仍可执行。查询响应不再充当调度完成证明。

## 本轮验证

| 范围 | 结果 | 证据 |
| --- | --- | --- |
| S3 opaque、S5 取消后迟到成功、S8 有效/过期租约、脚本参数与目录保护 | 5/5 | [定向日志](t22-optimization-evidence-2026-11-05/focused.txt) |
| 端口占用不得夺权、接管后旧端点必须失权 | 2/2 | [权限日志](t22-optimization-evidence-2026-11-05/authority.txt) |
| 源码构建、项目和消费者类型检查 | 通过 | 构建在首次 typecheck 中通过；夹具包装器漏传返回值导致类型检查失败，补回返回值后项目及消费者 tsc 均 exit 0；[首次日志](t22-optimization-evidence-2026-11-05/types-first.txt)保留 |

S8 直接连接正式端口：在监听已建立、激活未完成时明确暂停启动，客户端握手得到 `TRANSPORT_UNCERTAIN`，活节点也收到 uncertain；放行后核验原 Attempt，并在原资格内提交成功。过期分支仍由新 Attempt 核对，旧报告只能进入非权威观察。S5 同样直接连接正式入口，不再借助 readiness 代理。

取消的领取屏障及快照见 [领取证据](t22-optimization-evidence-2026-11-05/cancelled-action-claim.json)。源码哈希见 [索引](t22-optimization-evidence-2026-11-05/source-hashes.json)。完整子进程日志留在 `package/.artifacts/t22-optimization-2026-11-05/`；旧 T22 的 17 场景证据和哈希未覆盖。

未重新运行全量 Harness/Core、压力或双机测试。上述 7 项是针对本轮变化的复验，不能表述为当前源码重新通过整个 T22 矩阵；无断电或无停机高可用保证。
