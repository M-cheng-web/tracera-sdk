# 限制、隐私与运维

## 隐私默认值

自动采集的 Page、Referrer、HTTP、Resource 与 Error Source URL 会保留 Origin 与 Path，同时移除凭据、Query 与 Fragment。SDK 不会自动采集 HTTP Body、Cookie、Authorization、Access Key、DOM Inner Text 或输入值。

应用提供的 Tag、Route、自定义事件 Data、Error、Stack Trace 与 Tracking ID 仍可能包含敏感数据。请建立 Allowlist，并使用 `beforeEvent` 做最终事件脱敏。请求扩展是不可变初始化 Metadata，绝不能包含机密。Recorder 输入始终被遮蔽，但仍需 Block 敏感组件并验证真实 Replay Artifact。

## 隐私合规与用户同意后初始化指引（PIPL / 移动应用合规）

面向中国大陆及全球合规要求的业务应用（包括工信部移动 App 隐私合规检测、微信小程序隐私保护指引、iOS App Privacy 与 GDPR/PIPL），请遵循以下接入规范：

1. **同意后初始化（Consent-First）**：
   - 切勿在用户同意《隐私政策》之前调用 `createTracera(...)`、Android `TraceraClient.start(context, options)`、Swift `TraceraClient(options:)` 或 Objective-C `[TRCTracera startWithServerURL:accessKey:error:]`。
   - 推荐将初始化封装在统一的隐私授权回调中，在用户点击“同意”或本地已持久化有效同意标记后再创建客户端实例；未同意期间 SDK 不应注册任何全局监听或发起网络请求。
   - 如需在应用启动时预建实例并等待用户授权，可传入 `optOut: true`（静默不写任何本地存储、不发请求），待用户点击“同意”后再调用 `client.optIn()`；用户撤回同意时可随时调用 `client.optOut()` 立即停止采集并清空内存队列，或调用 `client.destroy()` 彻底释放资源。原生端的 `optOut()` 还会删除本机全部未上报数据（含崩溃记录），见[隐私退出](./native.md#隐私退出)。
   - 微信小程序须在调用 `App(...)`、`Page(...)` 与 `Component(...)` 之前创建实例，否则页面与生命周期不会被自动采集；需要等待用户同意时，先以 `optOut: true` 创建，同意后调用 `optIn()`。以 `Component(...)` 构造的页面会自动识别运行时 `this.route` 并采集 PV 与首屏渲染（不含 `this.route` 的普通子组件不会被误报）；若宿主 `Component` 钩子只读，可在页面显示时显式调用 `reportPageView({ route })`。
   - 用户登出业务账号时应调用 `client.clearUser()`（Browser 同步广播同源标签页强制轮转 `sessionId` 并清空面包屑），避免跨账号串号或录屏残留。
2. **第三方 SDK 与数据驻留清单披露**：
   - Tracera 采用**客户自有服务器自部署**架构，SDK 采集的遥测数据仅发送至客户自行配置的 `serverUrl`（客户自有域名与服务器），不会向 Tracera 官方服务器回传任何终端用户业务数据。
   - 在业务方的《隐私政策》与小程序隐私声明中，建议如实说明收集的技术故障排查信息类别（设备型号/系统版本、页面路径、匿名会话标识、错误堆栈、经用户授权的脱敏录屏或实时诊断会话）及用途（仅用于故障定位与性能优化）。
3. **敏感信息最小化与脱敏清单**：
   - 切勿将手机号、身份证号、邮箱、银行卡号或明文账号直接写入 `userId`（建议使用业务内部不可逆 Hash 或内部数字/UUID 标识）。
   - 使用 `@tracera/plugin-record-screen` 录屏时，除默认输入框脱敏外，务必为包含个人敏感信息或业务机密的 DOM 区域添加标记：`data-tracera-block` 屏蔽整个区域，`data-tracera-mask` 遮蔽其中文字，并在测试环境实测回放确认无明文泄露。
   - 使用 `@tracera/plugin-page-spy` 远程调试时，保持默认的用户显式授权弹窗机制，严禁绕过终端用户确认静默开启实时调试房间。
   - 微信小程序与小游戏发布前，必须将客户自有 Tracera 采集域名（HTTPS + 已备案域名）配置到微信公众平台 `request` 合法域名列表。

## 资源模型

- 事件 Queue：200 个事件、2 MiB。
- 单事件：64 KiB；普通 Collect：240 KiB；页面隐藏 `keepalive` Flush：`<= 48 KiB`；`pagehide` Beacon：`<= 32 KiB`。
- 插件：8 个名称、每个 8 KiB，Signal/Control 合计 32 KiB；控制与回执响应读取上限：64 KiB。
- 符号归档（`/api/symbols`）：压缩后上限 200 MiB，最多 2,000 个安全相对路径文件，需使用 `TRACERA_SYMBOL_KEY`（`sym_...`）。
- Exposure：1,000 个元素、16 个 Threshold Observer。
- `checkRequest`：并发 20 个、1 秒、可读响应 64 KiB。
- 请求扩展：16 KiB，并计入完整 Collect 字节预算。
- 最终请求 Header：32 项，名称 128 字符，单值 8 KiB，合计 32 KiB。
- Beacon 扩展：4 KiB。
- 本地诊断：64 个不同 Code，每个只保留一条截断后的最新 Message；不保留日志历史。
- Collect：在调用方有界 Flush 预算内发送，Transport 超时 5 秒，见[发送与重试](#发送与重试)。
- Recorder 保留的规范 Replay Data：默认 **1.5 MiB** UTF-8（可配置 128 KiB 至 4 MiB），每 25 秒或每 1,000 个录制事件重拍一次全量快照；完整 Artifact Upload Body（Gzip 压缩后）：默认 512 KiB（可配置 128 KiB 至 4 MiB）。JavaScript Engine 对象开销不属于该字节契约。

Browser IIFE gzip 预算为 55 KiB，WeChat MiniApp ESM 为 40 KiB。官方插件依赖采用动态导入，不进入 Browser Core。

## 发送与重试

| 端 | 压缩 | 重试 | 失败后 |
| --- | --- | --- | --- |
| Browser、H5、Electron Renderer | ≥ 2 KiB 且运行时支持 `CompressionStream` 时使用 gzip | 仅 `429` 与 `503`，最多再试两次，间隔从 250 毫秒起、不超过 2 秒；`Retry-After` 更长时丢弃该批，并暂停发送到该时刻 | 不保留该批事件 |
| Browser 页面隐藏 `keepalive` 与退出 Beacon | 无 | 不重试 | 不保留 |
| 微信小程序、小游戏 | 无 | 不重试失败批；遇到 `429` 与 `503` 时尊重 `Retry-After` 暂停后续调度发送 | 不保留该批事件 |
| iOS、Android 原生 | ≥ 2 KiB 时使用 gzip | 写入磁盘 Outbox 持久重试，不早于 `Retry-After`，规则见[持久发送](./native.md#持久发送) | 保留至送达、过期或被判定无效 |

服务端回执因 64 KiB 上限被截断时，Browser 与微信小程序/小游戏会把未出现在回执中的事件重新入队，次数有上限。

## 故障排查

**启动时出现 `TraceraConfigError`** —— 修正静态配置。SDK 会有意拒绝未知 Key、格式错误的 `/api` URL 与非法范围。

**事件已在本地接受，但服务端不存在** —— 本地 `accepted` 只表示已入队。请先用 `POST {serverUrl}/collect-verify` 做零污染探针检查认证、License、协议与能力矩阵，再从浏览器 Network Panel 与服务端日志检查 Origin、Access Key、Schema、Quota、License 或依赖拒绝。

**微信小程序/小游戏出现 `READONLY_HOST` 诊断** —— 宿主运行时将 `wx.request` 定义为只读或不可配置属性，SDK 已安全降级并保持自身上报正常。请将业务请求入口改为 `client.wrapRequest(wx.request)`（或 `wrapRequest(client, wx.request)`）显式观测。

**明文 HTTP 内网环境使用录屏插件** —— `crypto.subtle` 在非安全上下文不可用时，SDK 会自动使用内置纯 JS SHA-256 计算内容摘要，不会抛出异常；仍建议生产环境启用 HTTPS。

**请求到达网络前被取消** —— 在 `getDiagnostics()` 中检查 `REQUEST_HEADERS_HOOK_FAILED` 或 `BEFORE_BEACON_FAILED`。认证 Hook 无效或抛错时，本次尝试按失败关闭，绝不会恢复默认凭据。

**请求失败后没有重试** —— Browser 只对 `429` 与 `503` 做有限重试，微信小程序/小游戏不重试失败批（但遇 `429`/`503` 会尊重 `Retry-After` 退避暂停），见[发送与重试](#发送与重试)。这些端不保证完整性，也不保留失败批次。

**没有 PageSpy 入口** —— 安装并 `use` 插件，确认一次成功的普通 Collect 携带 Presence，且服务端返回严格 Room Control。不存在轮询路由。

**PageSpy 在严格 CSP 下失败** —— 可选上游 DevTools Runtime 可能需要动态代码求值。不得静默增加 `unsafe-eval` 或放宽整个应用策略。应为宿主明确审查并限定策略，或不安装 PageSpy；Browser Core 仍可使用。

**录屏没有附件** —— Replay 需要完整基线、错误事件与已提交 Artifact。检查内存/Artifact 预算、对象存储与本地诊断。HTTP 失败不会触发录屏。

**SSR 导入失败** —— 导入包没有副作用，但 `createTracera` 需要真实 Browser。只在 Client 生命周期中初始化。

## 版本与迁移

所有公共包与系统 Agent 使用根 `VERSION` 同步发布。应用 Schema V2、插件 API 与 Agent 线协议版本保持独立。根 `CHANGELOG.md` 是唯一 Suite 变更历史。

从旧集成迁移时，将其视为一次全新接入：初始化 Client 模型，把自定义数据映射到严格 V2 事件，并移除对 SDK 侧 License、送达 ACK 或 Remote Config 的假设。不存在自动迁移、V1 Parser 或 Package Alias 层。

## 安全报告

遵循仓库 `SECURITY.md`。不得在公开 Issue 中放入真实 Access Key、客户遥测或录屏。Browser 采集 Key 本质上公开，但服务端仍必须执行 Origin、Rate、Size 与滥用控制。
