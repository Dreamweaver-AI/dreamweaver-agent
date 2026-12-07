# T20 首次握手的响应预算

2026-10-29，Windows x64，Node.js 24.17.0。本记录只覆盖握手传输，不作为 T20 或 P4 结项证明。

协调端在成功的 `session.getInfo` 响应头中附加 `harness-max-response-bytes`，其值与响应的 `DomainInfo.maxResponseBytes` 相同。SDK 对首次握手验证该头为正安全整数，按声明的字节数逐块限流，收到完整响应后核对响应字节数、主体绑定和头/响应中的上限。头缺失时保留旧版 4 MiB 握手限制；无效、超限或不一致的响应保持 `TRANSPORT_UNCERTAIN`。连接建立后已有会话继续使用首次确认的上限，不因后续响应头改变预算。

构建后执行 `node --import tsx --test --test-concurrency=2 harness/test/t20-custom-handshake.test.ts harness/test/t20-long-principal-handshake.test.ts harness/test/t20-handshake-budget.test.ts harness/test/connection.test.ts`，结果 14/14 通过；`npm run typecheck` 通过。真实 SDK、HTTP、SQLite 的自定义 8 MiB 用例中，主体为 2,200,000 字节，实际握手响应 4,400,542 字节，SDK 成功连接。定向测试另覆盖缺头兼容、无效及不一致的头、超过头限额、以及已有会话不自动增额。

该机制的资源边界依赖连接端点可信：响应头不是本地受信任配置。错误或恶意端点可公布很大的正安全整数并发送大量数据；SDK 虽会在其声明的有限字节数处停止，并对到达的块逐步进行 UTF-8 解码以避免另外拼接完整二进制缓冲区，但仍需保存和拼接文本，JSON 解析也产生额外内存开销。它不提供独立于端点声明的本地内存上限或全局并发内存上限；Node.js 的最大字符串长度也意味着并非所有安全整数范围内的响应都可解析。需要本地预算或其他传输设计，才能保证抵抗恶意端点并支持任意大小的有效响应。

超长主体还有独立请求预算问题。使用相同 2,200,000 字节主体、默认 `maxPayloadBytes=1,048,576` 和 8 MiB 响应上限时，原始 HTTP 首次握手返回 200，但携带所返回 binding 的后续 `session.getInfo` 请求体为 2,200,168 字节，返回 HTTP 413 `LIMIT_EXCEEDED`。提高响应限额不能使该会话的后续请求装入请求限额；该问题未在本次握手修改中解决。

当前部署的可行临时办法是由宿主显式配置 `maxPayloadBytes: 4_194_304`、`maxResponseBytes: 8_388_608`：真实 SDK/HTTP/SQLite [定向测试](../../../harness/test/t20-principal-payload.test.ts)中，相同长主体握手及后续 `getInfo` 成功，短主体伪造长主体 binding 得 `SESSION_MISMATCH`，4,300,164 字节请求得 HTTP 413，替换令牌主体后旧 Session 仍得 `SESSION_MISMATCH`；测试 1/1 通过。明确提高请求上限意味着接受更大的完整请求体及相应资源成本，不能称为保留原来的 1 MiB 配置边界。不同主体或业务请求可能需要不同容量，4 MiB 只是此夹具可用的设置，不是通用下界。

增大请求配置也改变后续响应容量分析的输入：应以新公布的 `maxPayloadBytes` 及相关投影、主体、运行限制和历史兼容数据重新证明完整上界，不能继续使用按旧 1 MiB 请求限制推导的数值。当前 `responseFloor` 依据已存记录和水位，并未证明增大请求上限后所有未来 View 和 HistoryRecord 均能装入响应；8 MiB 在本测试中只验证了握手和 `getInfo`，并非完整容量证明。没有自动提高请求上限，默认限额下的长主体失败证据仍有效。

静态认证热替换后，新主体的规范化 binding 本身若超过请求体上限，任何带绑定的后续请求均无法装入；此时首次空绑定握手单独计算稳定预算 `R`。以主体、域和固定域信息构造完整握手 envelope，将请求 ID 置空、结果上限置为 `Number.MAX_SAFE_INTEGER`（保留最多 16 位十进制空间），再加 `6 * maxPayloadBytes` 作为规范 JSON 字符串转义的保守请求 ID 空间；`R` 取该值与域基础响应上限较大者，并检查安全整数。相同主体和域参数的值不因请求 ID 改变。该机制不会改变其他主体已有 Session 的预算，也不改变请求体门禁。

[热替换定向测试](../../../harness/test/t20-replaced-principal-handshake.test.ts)的首个场景中，原主体的 Session 保持 4,194,304 字节上限；替换配置新增 2,250,000 字节中文主体后，SDK 握手成功，响应 4,500,533 字节，公布预算 10,791,992 字节；90 万字节转义请求 ID 的原始握手也返回相同预算。后续带绑定请求仍因 1 MiB 请求体上限拒绝。首个场景通过，构建及相关连接回归曾 19/19 通过，类型检查通过。

第二场景仍是**红测**：`maxPayloadBytes=100,000`、基础响应上限 1,024，热替换新增 6,000 字节主体，其 binding 可以放入请求，但包含主体两次的握手超出基础响应上限，SDK 返回 `TRANSPORT_UNCERTAIN`。这一主体可能正常发起带绑定业务请求，因此不能只在握手虚增预算而让查询服务继续使用较小基础上限。必须先为所有可发请求的主体证明并公布一致的全域响应预算，才能关闭该场景；当前实现不宣称已解决。
