# Message Layer

状态：已实现公开 HTTP RPC、私有节点校验和 Driver 通道、真实客户端连接、固定 SessionBinding、静态认证及操作/定义授权。

职责依据：[DESIGN D01](../../../doc/v1/DESIGN.md#D01)。本目录不代表独立部署服务。

## 职责

- 定义寻址、节点工作分配及受控请求路由。
- 管理投递关联、响应恢复和报告去重，复用持久事实与待办。
- 为跨节点协作提供通信接缝，维持原调用和分配身份。

## 内部边界

- Run/Action 的权威结果和 Core 迁移由 Execution Engine 决定。
- 请求处理函数通过装配注入，不反向导入 Execution Engine。
- 普通调用方不能通过消息入口伪造工作资格或执行结果。
- 宿主注入 `assertAuthority`：信封校验后、二次认证前检查，握手/只读成功结果返回前复查；未激活及旧协调 endpoint 拒绝接入。变更用例保留真实回执/uncertain，不因事后 fencing 改报确定拒绝。
- SDK 固定每次 CallOptions 的 signal/timeout 快照，事件添加/移除使用同一 signal；结束等待不取消业务 Run。

## 允许依赖

- 共享 `contract` 的纯契约、JSON 和错误定义。
- `persistence` 的私有入口；不访问其他业务模块的实现文件。
- 模块互引使用私有入口，不经根公共 `index.ts`。

## 主要任务

- 建立认证节点的工作分配、回执及查询协议。
- 按稳定身份去重并恢复连接中断后的投递。
- 接入 Engine 注入的处理用例，验证同库父子关联与跨节点通信。

`index.ts` 为私有入口，提供客户端、RPC 服务及 `StaticAuthentication`。宿主通过 `replace` 原子替换凭证配置，每次请求重新认证；查询和节点处理器均由 bootstrap 注入。`POST /v1/node` 的私有节点协议不进入 PublicRPCMap；worker 另需显式 nodeIDs、nodeOperations 及所有登记定义（含 policy）的权限。业务领取与采用复查原主体授权；已认证的原 Attempt 报告可在业务授权撤销后保留待验证资料，但不会因此取得结算资格，已撤销的 worker 凭证仍被拒绝。

SDK 复用受限 JSON、绑定验证、signal 清理和连接池；不确定注册、续期、领取与报告沿用原语义身份重投。Driver 工作及回报使用私有节点通道关联完整 frame 输入、固定版本、节点 incarnation 和分配身份；协调端验证来源并条件接纳，重复报告不覆盖权威结果。业务资格及其恢复条件见 [T16 结项](../../../doc/v1/reports/t16-close-2026-10-29.md)。公共包只选择性导出 connectHarness，不导出服务或认证工具。实施及新证据见 [TASKS](../../../doc/v1/TASKS.md)。

启动激活、RPC 权威门禁及 SDK 监听清理的本轮证据见 [T03 复审修复记录](../../../doc/v1/reports/t03-review-fixes-2026-10-26.md)，原报告保留当时结果。

submit 由注入的 Engine 用例处理；等待期间复查当前凭证和操作授权。调用中止或连接断开不取消持久命令。完整请求体仍先受当前 `maxPayloadBytes` 限制。
