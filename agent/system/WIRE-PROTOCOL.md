# 系统 Agent 线协议

系统 Agent 拥有一套仅出站协议，与应用遥测 Collect Envelope 相互独立。当前线协议
版本为 `1.0.0`（`1.x` 主版本范围向后兼容），由 `tracera.go` 中的 `ProtocolVersion` 定义。

握手鉴权通过后，Agent 在 `CheckFingerprint` 响应中声明显式能力集（例如
`["container_logs_filter", "container_crash_events"]`），Hub 在调用带过滤参数的容器日志
检索（`GetContainerLogs`）或独立容器崩溃遗言拉取（`GetCrashEvents = 6`）前必须 fail-closed
核对能力集。协议版本不兼容与凭据拒绝分离（`426 Upgrade Required` 不触发永久停连，仅 `401/403`
凭据拒绝进入 `ErrAccessRejected`）。

规范的可执行契约由 Agent 源码拥有：

- `agent/profile.go` 拥有连接配置及其 Schema 版本。
- `agent/client.go` 拥有 WebSocket Header、CBOR Frame、Challenge 处理、重连行为与 Agent User-Agent。
- `agent/fingerprint.go` 和 `agent/keys.go` 拥有稳定宿主身份与密钥证据。
- `agent/handlers.go` 和 `agent/response.go` 拥有有界命令与响应。
- `internal/entities/` 拥有 CBOR/JSON 事实结构。
- 相邻 Go 测试是各项契约的符合性证据。

为保持兼容，`X-Tracera-Agent-Version` 携带线协议版本；Binary Suite 版本由
`User-Agent` 与采样系统事实携带。测试会分别断言这些不同的值。

Hub 可以实现这套公共契约，但 Agent 不引入 Hub、数据库、Admin 或应用 SDK 代码。
协议变更必须显式修改 `ProtocolVersion` 并补齐匹配测试；Suite 版本变化不代表线协议变化。
当前连接配置为严格 Schema V3，只保存系统身份、Hub 地址、公钥和凭据；它不再承担采集能力开关。远端公网 Hub 必须使用 HTTPS/WSS；仅回环地址（`localhost`/`127.0.0.0/8`/`::1`）或在私网（RFC1918 / ULA / Link-Local）显式启用 `--allow-insecure-http` 时允许使用 HTTP/WS。

每条 WebSocket 连接都必须先完成不可重放的 Hub 身份挑战。Agent 在握手头 `X-Tracera-Agent-Nonce` 中提交 32 字节随机 nonce，Hub 再生成独立的 32 字节随机 nonce，并对域隔离消息 `tracera-agent-challenge-v2 + systemId + accessKey + base64url(agentNonce) + base64url(hubNonce)` 签名；Agent 只接受与当前连接随机数绑定的首次有效挑战，并拒绝重复 Hub nonce。未经验证的连接不能执行采样或详情命令。

临时连接失败使用带抖动的有界指数退避（约 2 秒起步，最大 2 分钟），验证成功后重置；明确的凭据拒绝停止自动重试。请求帧、响应帧、解码深度、集合大小、并发详情命令和日志返回量均由协议实现设置硬上限。
