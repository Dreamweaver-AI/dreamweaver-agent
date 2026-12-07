# T23 双机验收入口

从 `package/` 运行，使用已有 Node 24 和 Python 3.9+；双机模式额外需要 Paramiko。依赖只在本项目和本次远端目录使用，不安装全局依赖。

```powershell
# 一个本机合并冒烟：隔离 SDK 装配、接管后丢响应、报告重投、伪造拒绝。
python harness/scripts/verify-t23.py --group smoke --output .artifacts/t23-new-smoke

# 在同一源码/SDK 上运行七个有限双机场景；复用两条认证连接。
python harness/scripts/verify-t23.py --group dual --scenario all --bundle .artifacts/t23-new-smoke/bundle --output .artifacts/t23-new-dual --ssh-host xn-a.suanjiayun.com --ssh-port 50470

# 只复验重启的有效/过期资格，或选一个具体场景。
python harness/scripts/verify-t23.py --group dual --scenario restart-checks --bundle .artifacts/t23-new-smoke/bundle --output .artifacts/t23-new-restart --ssh-host xn-a.suanjiayun.com --ssh-port 50470

# 已确认进程退出后，收集独立效果库和协调库的只读审计副本。
python harness/scripts/verify-t23.py --group collect --from-run .artifacts/t23-new-dual --output .artifacts/t23-new-db-evidence --ssh-host xn-a.suanjiayun.com --ssh-port 50470
```

`--group` 仅允许 `prepare / smoke / dual / types / collect`；`prepare` 只构建、打包和独立安装，`types` 先构建当前源码再检查项目及现有消费者类型，避免读取旧 dist。`--scenario` 允许 `transport / policy / partition-valid / partition-expired / restart / cancel-before-claim / cancel-late`；`all` 和 `restart-checks` 必须用于 `dual`。单组通过不表示整个 T23 已完成。入口拒绝空参数、未知组/场景、不合法组合和端口，输出目录必须是 `.artifacts/` 下未存在的新目录。

调用方、父节点、目标节点分别独立安装同一个 SDK tarball；部署清单逐文件保存 SHA-256。调用方只包含 `caller.mjs`，父节点只包含 `origin.mjs`，目标实现和固定策略只放进 `target/target.mjs`。业务装配代码通过包名导入公开 SDK；`host.mjs` 是可信部署夹具，私有导入不出现在消费者中。

复用 bundle 和上传前，同时核对完整源码集合、解包目录与实际 deployment.tar.gz 的文件集合和内容摘要；拒绝旧压缩包、重复成员和非普通文件。构建配置也纳入源码身份。旧清单缺少这些配置记录时需重新 prepare，不修改原证据。

代理的 hold-request 超期、客户端断开或代理关闭均取消该次尚未转发的请求，不在超期或收尾时偷偷放行。只有显式 release/restore 才释放仍有效的保持；已经到达上游的效果不能因此推断撤销。代理 close 同时中止本次上游连接。

Windows 运行调用方、父节点和调用路径代理；Linux 运行单实例协调服务、目标节点、独立 SQLite 效果服务及单路径代理。业务 SSH transport 与控制 SSH transport 分开。网络代理只在真实 HTTP 数据路径中中断、保留或原字节重发，不改身份、授权或成功回执；保留真实过期/取消拒绝。所有门禁、保持和查询均有期限，取消通过完成的 `actionAvailable=true` 领取作为调度屏障。

SSH 优先从进程环境变量 `SuanJiaYunPassword` 读取密码；没有密码时使用既有 key/agent 认证。验证已有 known_hosts，不自动信任陌生主机。密码不传给 Node 子进程，不进入命令参数、文件或日志。远端只创建 `~/sj-tmp/t23-<时间>-<随机值>/`；优先复用可用 Node 24，缺失时在本次目录安装固定的 v24.17.0 并对照官方 SHASUMS256 校验。不会修改旧项目、全局 Node 或防火墙。

原协调库只在原路径重启。`collect` 在进程退出后生成离线 SQLite backup，在审计副本中将测试域 `cursor_secret` 置零；副本明确标注不能启动或用于恢复，原库不变。SDK/部署 archive、完整日志、首次失败、PID/退出确认和数据库副本留在 `.artifacts/`，远端原库保留在对应专属目录。只通过本次持有的进程句柄或核实 `/proc/<PID>/cwd` 与完整脚本路径后停止进程；退出时恢复代理并关闭本次隧道。

报告和本次实际执行命令见 [T23 验收记录](../../doc/v1/reports/t23-2026-11-05.md)。本入口不运行全量 Harness/Core、压力测试或 `npm run check`，不提交、推送，也不关闭 T24/P5。
