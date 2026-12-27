# 变更日志

> 当前 `VERSION`（`1.0.0`）处于首次正式发布前收口阶段；正式发布时将随 `tracera` 与 `tracera-release` 同步归档并创建 `v1.0.0` Tag。

## 未发布

### 审计修复（影响接入或升级的变更）

- **协议**：`deliveryReceipt` 独立生效，`collectionPolicy` 或 `pluginControls` 非法时只记录诊断，不再作废整包回执；相应地，`parseCollectControlEnvelope` 返回的 `collectionPolicy` 可能为 `null`（TypeScript、Kotlin、Swift 一致）。无 `errorName` 的控制台错误只要带有 `frames` 或 `causes`，就按统一规则校验，非法时只拒绝该事件。结构化 JSON 上限（深度 8、4,096 个 Key、数组 256 项）写入 `TRACERA_PROTOCOL_LIMITS` 与 `protocol/limits.json`，数值未变。
- **原生隐私**：iOS 与 Android 的 `optOut()` 立即停止上传，并删除本机全部未上报数据，包括崩溃记录；`initialOptOut` 启动只暂停，不删除。
- **Android**：`REASON_LOW_MEMORY` 不再上报为 `native_crash`，不计入崩溃率。
- **录屏**：遮蔽与屏蔽选择器取默认标记、本地选项与远程策略的并集。文档中的标记更正为 `data-tracera-mask` 与 `data-tracera-block`；此前文档写的 `rr-ignore` 不能遮蔽已显示的内容，请检查现有页面。
- **小程序与跨端框架**：npm 包可直接被微信开发者工具构建；`@tracera/uniapp` 已物理废弃，UniApp（Vue 3）与 Taro（React/Vue）的 H5 与微信小程序目标分别直接复用 `@tracera/browser` 与 `@tracera/wechat-miniapp`（详见[支持平台](docs/platforms.md)与[框架接入](docs/frameworks.md)）；微信小程序/小游戏传输补齐 `429/503 Retry-After` 退避尊重。
- **符号制品契约**：全三仓统一符号制品 `kind` 枚举为 `sourcemap_bundle` / `dsym` / `proguard` / `elf`（`cli/artifacts` `--type` 与 Apple/Android 构建脚本同步收敛），并修复 `tools/tracera-sourcemaps.mjs` 在 Vite 5/6 esbuild 配置加载期的多余 hashbang 语法错误。
- **命令行工具**：符号上传、发版检查与 MCP 配置在输入不完整或校验失败时返回非零退出码，不再报告成功。
- **主机 Agent**：Windows 计划任务不再因 stderr 输出而中止；安装失败时恢复旧版本；单个请求参数错误返回 `INVALID_REQUEST`，不再断开连接；容器日志脱敏覆盖更多凭据格式。Windows 安装请使用 `-AccessKeyFile`，在当前会话中用管道传入密钥无法生效。
- **服务端示例**：改用 `parseCollectRequestTolerant`、有上限的 gzip 解压与四态 `deliveryReceipt`。
- **开发环境**：Node.js 要求收紧为 `>=22.22.2 <23`；新增 `pnpm test:tools`；构建、测试、示例与打包检查脚本可在 Windows 上运行，发版组装仍需 macOS 或 Linux。

### 公共协议（`@tracera/protocol`）

- 建立严格、平台中立的 Collect V2 线协议、事件目录、复杂度限额与语言中立符合性 Fixture（`protocol/`）；`@tracera/protocol` 为完整受支持的 Node.js 服务端契约。
- 支持 5 类独立应用运行域（`web`、`wechat_miniapp`、`wechat_minigame`、`ios`、`android`）与 5 端原生交付 Profile（1:1 映射），显式区分 `runtimePlatform` 与 `framework`。
- 新增一等 `appVersion`、有界首触渠道 `meta.attribution`、页面稳定标识 `pageIdentity: { key, name? }`、结构化错误堆栈/面包屑/`fingerprint`、`requestExtensions` 与 `deliveryReceipt`（四态互斥终态回执）。
- 新增独立只读连通探针 `POST {serverUrl}/collect-verify`（零落库、零配额消耗）与独立项目级符号上传协议（`POST /api/symbols/upload-tickets` → `PUT` → `complete`，上限 200 MiB，使用 `TRACERA_SYMBOL_KEY` `sym_...`）。
- 统一宽容/严格模式结构化事件嵌套深度上限，移除冗余 `meta.serviceName` 与 `error/custom`，统一 `serverUrl` 自动归一化（兼容带或不带 `/api` 后缀）。

### Web / H5 / 框架与 Electron Renderer（`@tracera/browser`）

- 全部主流 Web 框架（Vue 2/3、React、Nuxt、Next、Angular、Svelte）与 Electron Renderer 统一直接消费 `@tracera/browser`，不再维护独立框架包装包；内置 `captureReactError` 与 `createVueErrorHandler` 辅助函数。
- 支持隐私合规静默启动 `optOut: true` 与运行时 `optOut()` / `optIn()` / `isOptedOut()`；统一 5 端 Session 生命周期（默认空闲 30 分钟可配 1 分钟–24 小时、绝对存活 12 小时不可延长），匿名态首次登录保留会话并 Flush 切点，切号或 `clearUser()` 清空面包屑与错误限流、强制轮换 `sessionId` 并通过 `BroadcastChannel` + `tabInstanceId` 防止同源/克隆标签页串号。
- 严格保持宿主 `fetch` / XHR / Promise 原始语义（仅在配置 `checkRequest`、非流式且 ≤ 64 KiB 时安全 `clone()` 并在 `finally` 取消未读流）；常驻非卸载路径 ≥ 2 KiB 自动启用 Gzip 压缩与 `429 Retry-After` 退避；后台隐藏采用 `<= 48 KiB` `keepalive` Flush，`pagehide` 仅发单个 `page_end` Beacon。
- 新增 30 条环形操作面包屑、`console.error(Error)` 真实堆栈保留、有界错误限流器、标准 `web-vitals` 轻量采集与 Session 首触 UTM 冻结。

### 官方浏览器插件（`@tracera/plugin-page-spy` / `@tracera/plugin-record-screen`）

- 保持基于 Plugin API v1 的显式延迟加载（仅在 `client.use()` 后按需动态导入）；Core 零上游依赖。
- `@tracera/plugin-page-spy`：内置开箱即用敏感字段脱敏 `dataProcessor`、一次性 Ticket 边界防竞态（修复上游 `WebSocketPlugin.onInit()` 覆写 `window.WebSocket` 导致房间建连丢失 `tracera.pagespy.ticket.*` 协议头的问题），以及 `403` / `SUSPENDED` 立即停服清理。
- `@tracera/plugin-record-screen`：默认关闭 Canvas 劫持、默认 1.5 MiB 内存缓冲与 512 KiB 压缩后上传上限、按 `sessionId` 确定性采样与切换即清缓冲重拍基线，并在非 HTTPS 内网环境下内置纯 JS SHA-256 兜底。

### 微信小程序 / 小游戏（`@tracera/wechat-miniapp`）

- 复用私有 `miniapp-core`，提供统一 options 风格公开门面（`createTraceraWeChatMiniApp`、`createTraceraWeChatMiniGame`）与零 Promise 破坏请求观测；兼容只读/冻结 `wx.request`（输出 `READONLY_HOST` 诊断并提供 `wrapRequest` 显式封装），补齐 `429/503 Retry-After` 退避尊重。
- 物理移除独立 `@tracera/uniapp` 包；UniApp（Vue 3）与 Taro（React/Vue）的 H5 / 微信小程序构建经实测分别直接复用 `@tracera/browser` 与 `@tracera/wechat-miniapp`（通过条件编译或 Taro 端文件后缀隔离，零跨端桥接黑盒）。
- 补齐微信小程序 `wx.getNetworkType` 网络类型采集、`Component()` 构造页面自动采集（基于运行时 `this.route` 识别，不误报普通 UI 子组件）与小游戏 `wx.onError` / `wx.onMemoryWarning` 监听（绝不为小游戏伪造 View）；同步提供 `examples/wechat-miniapp`（支持 `miniprogram-automator` 活体探针）与 `examples/wechat-minigame` 自跑示例。

### 原生应用（`native/apple` / `native/android`）

- `native/apple`（Swift Package / CocoaPods `Tracera`）：内置精简 MIT `KSCrash`（含 `PrivacyInfo.xcprivacy`、`NOTICE` 与 `LICENSE-APSL-2.0`）、纯 C 栈上静态缓冲 Hang 采栈、SQLite WAL 持久 Outbox（严格四态 `deliveryReceipt` 驱动、Gzip 压缩与 `429 Retry-After` 退避）；新增自动冷启动耗时采集（基于进程启动时间并过滤 `ActivePrewarm=1` 预热与超 60 秒后台启动）、SwiftUI `.traceraScreen(_:name:client:)` 屏幕修饰符（防重叠转场误关闭并兼容 Session 轮换）、`TraceraURLSession(client:session:)` 宿主会话复用及 `upload` / 流式 `bytes`（SSE）支持，并新增可选 `pnpm apple:sim:test` iOS Simulator 验证入口。
- `native/android`（Maven `io.tracera:tracera-android`）：内置精简 MIT `xCrash`（Docker NDK r28 实编 4 ABI 16KB 页对齐 AAR，移除非信号安全 `dl_iterate_phdr()`）、Java/ANR 栈帧规范化、独立面包屑存储与 SQLite WAL 持久 Outbox。
- 原生双端已完成源码、符合性测试、候选制品、脱仓消费者编译，以及 iOS Simulator（真 `SIGABRT` 重启补报 + dSYM 还原）与 Android Emulator（R8 ProGuard + 真 `SIGSEGV` ELF 还原）端到端活体验证；物理真机装机实采留待 `v1.0.0` 发版前联调阶段。

### Go 主机监控 Agent（`agent/system`）

- 独立于应用 Collect 协议域，支持 `linux-amd64`、`linux-arm64`、`darwin-arm64`、`windows-amd64` 四平台静态二进制与宿主机生命周期安装器（升级自动复用本机 `profile.json` 与身份，支持 `--ca-cert`、`--proxy-url` 与私网 `--allow-insecure-http`）。
- 强制默认 HTTPS/WSS + 双 32 字节随机数 Ed25519 挑战 + `X-Tracera-Machine-Id` 机器身份头；区分可恢复授权暂停低频退避与永久认证拒绝停连；新增 Docker 容器时间窗/关键词脱敏日志检索、容器异常退出/OOM 最后 50 行崩溃遗言捕获与进程级 `bootId` 游标回绕保护。
- 构建基线升级至 Go `1.27.5`，通过 `govulncheck` 零可达漏洞门禁；Windows 物理主机实装验收留待后续人工补齐。

### 开发 CLI、符号化与交付工具链（`tools/` / `cli/artifacts` / `skills/`）

- 新增零依赖 `tools/tracera-cli.mjs`（`symbols upload`、`release-check`、`verify`、`mcp init`）、SRI 兼容 Source Map 注入库 `tools/tracera-sourcemaps.mjs` 与静态 Go 原生符号上传 CLI `cli/artifacts`（`tracera-artifacts`）。
- 新增 5 个规范 Skill 模板（`application-sdk`、`system-agent`、`tracera-fix`、`tracera-release-check`、`tracera-user-trace`），严守前端/主机/指标与日志三监控域默认隔离；不发布 npm Registry，统一生成 5 个应用端双文件离线 ZIP（`browser`/`wechat-miniapp`/`wechat-minigame`/`ios`/`android`）与 4 个主机 Agent 双文件离线 ZIP 交由 `tracera-release` 分发。
