# T24 复审收尾

修复默认测试入口与验收子进程期限两项问题，未修改 Harness 运行时、公共协议、备份/恢复工具或历史验收记录。未提交、未推送。

## 修改

- `t24-query-race.test.ts` 原先强制要求 T24_OUTPUT，而普通 npm test 会自动收集该文件。复审默认环境下两项均在进入业务逻辑前失败。现在未指定变量时在 .artifacts 下创建唯一目录，指定目录时保持原归档方式。
- `verify-t24.mjs` 通过私有 `t24-step.mjs` 执行有界子步骤：默认 120 秒、超时终止直接子进程，保存部分输出及完整错误、退出和耗时诊断，随后由 runner 写失败摘要并停止。Git 元数据命令设置 15 秒期限。超时不声明业务取消或后代进程已全部停止。
- operations/all 纳入一个小型 runner 回归，验证正常退出与真实挂起子进程的终止及日志；不把超时控制加入生产运行时。

## 实际验证

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| 默认环境两项查询测试＋runner 正常/超时回归 | 3/3 | [focused.txt](t24-optimization-evidence-2026-11-05/focused.txt) |
| 指定 T24_OUTPUT 的 Run 查询路径复验 | 1/1（重复路径，非新增场景） | [configured.txt](t24-optimization-evidence-2026-11-05/configured.txt) |
| 正式 runner types：构建、项目及消费者类型 | 全部通过 | [summary.json](t24-optimization-evidence-2026-11-05/types-summary.json)、[steps.json](t24-optimization-evidence-2026-11-05/types-steps.json) |

本轮默认入口失败已修复；没有重新运行完整 npm test/check、运维矩阵或双机验收。T24/P5 结项仍依据原证据与本轮定向补充，不表述为当前工作区重新通过整套测试。

完整 types 产物在 `package/.artifacts/t24-fix-types-20261105/`，本轮代码摘要见 [source-hashes.json](t24-optimization-evidence-2026-11-05/source-hashes.json)。
