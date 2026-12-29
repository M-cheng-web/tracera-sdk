# Pipeline 架构

Browser 使用 TypeScript Web Pipeline。微信小程序与微信小游戏使用同一个私有 MiniApp Core 和微信适配器。Apple、Android 分别用 Swift/C 与 Kotlin/C++ 实现相同语义阶段。Collector 是事实 Producer，不是 Sender。共享 Schema、Fixture、Identity 与 Hook 顺序，不代表在原生运行时嵌入 JavaScript。

## 能力所有权矩阵

下表定义当前能力 owner、消费路径与验证边界。权威路径旁不保留兼容实现。

| 能力 | 规范源码 owner | 当前 Consumer | 目标与证据 |
| --- | --- | --- | --- |
| Collect、Beacon、Control 与 Artifact 线契约 | `protocol/` 与 `packages/protocol` | Browser、微信小程序/小游戏、官方插件与 Custom Server | V2 Schema、Catalogue、Limit、Fixture 与一个严格解析器；符合性和独立包解析 |
| 事件身份、Session、采集时上下文、Hook、Queue 与批处理 | `packages/internal-core` | Browser 与 MiniApp Core（微信小程序/小游戏） | 共享 Session 状态机与按上下文分段的 Pipeline；单元与架构测试 |
| 本地与远程采集策略 | `packages/internal-core` | Browser 与微信小程序/小游戏 | 一个合并/证据模型；运行时测试验证策略控制 |
| Browser Client 生命周期与公共方法 | `packages/browser` | Web、H5 与 Electron Renderer | 初始化/导航/BFCache/Session/Destroy，以及显式事件、错误、指标、User、Tag、Flush 与诊断 API；单元及三浏览器测试 |
| Browser HTTP 与错误事实 | `packages/browser/src/collectors` | Browser 应用 | Fetch/XHR/Error/Performance Collector 只提交 Candidate；单元及三浏览器测试 |
| Browser 关闭与隐藏发送 | `packages/browser` | Browser 应用 | `pagehide` 有界 `page_end` Beacon 与 `visibilitychange` `<= 48 KiB` `keepalive` Flush；三浏览器测试 |
| MiniApp 身份、上下文、Queue 与 Transport | `packages/miniapp-core` | 微信小程序与微信小游戏适配器 | 一个内存 best-effort Core；零 Promise 破坏、`readonly_host` 诊断、`wrapRequest`、`Retry-After` 退避与清理契约测试 |
| 微信小程序/小游戏适配器 | `packages/wechat-miniapp` | 原生微信小程序、UniApp `mp-weixin`、Taro `weapp` 与微信小游戏 | App/Page/Component/Error/MemoryWarning/Request Hook，先比较再恢复、只读 `wx.request` 降级且不为小游戏伪造 View |
| Apple 原生 Core | `native/apple` | Swift 与 Objective-C iOS | Swift Package/CocoaPods、静态 KSCrash/C Signal Record、持久 Outbox、Receipt、Lifecycle/Network/Hang 集成 |
| Android 原生 Core | `native/android` | Kotlin 与 Java Android | 16 KB 页对齐 Maven AAR、Java/C++ Crash、ANR、Lifecycle/OkHttp 与持久 Outbox |
| JS Source Map 注入与上传库 | `tools/tracera-sourcemaps.mjs` | Vite、Rollup、Webpack、esbuild 与 `tools/tracera-cli.mjs` | SRI 与 chunk 哈希前注入配对 `debugId`、清单输出、流式 ZIP 上传与回执后 `.map` 剥离 |
| 统一 Node 开发与 CI CLI | `tools/tracera-cli.mjs` | 前端/小程序 CI、开发者本机与 AI IDE | JS Source Map 上传（`symbols upload`）、CI 发版门禁（`release-check`）、接入探针（`verify`）与 MCP 初始化（`mcp init`）；分工边界见[原生可靠性与调试制品](./native.md) |
| 原生 Debug Artifact CLI（`tracera-artifacts`） | `cli/artifacts` | Xcode、Gradle Build 与原生 CI Runner | 静态 Go 二进制，凭 `TRACERA_SYMBOL_KEY` 执行最高 200 MiB 原生符号 Manifest 打包与无总超时流式上传 |
| 异步请求归因 | 运行时专属 HTTP Collector 与 `packages/internal-core` Snapshot | Browser 与微信小程序/小游戏 | 请求开始时间、View、Session、User 与策略在完成前保持冻结；定向单元及浏览器测试 |
| Web 框架宿主 | `@tracera/browser` 公共 API 与文档接入配方 | Vue 2/3、React、Nuxt、Next、Angular、Svelte 与 Electron Renderer | 无独立框架包装包；三浏览器宿主语义与离线 tarball 消费验证（Electron Renderer 共用 `@tracera/browser` 契约） |
| PageSpy 控制 | `packages/plugin-page-spy` | 显式安装 Browser 插件 | 带命名空间的 Signal/Control 侧链与延迟上游加载；单元、三浏览器与全栈闭环测试 |
| 录屏 Artifact | `packages/plugin-record-screen` | 显式安装 Browser 插件 | Ticket/Upload/Complete 侧链与已提交错误附件；单元、离线 tarball 与全栈闭环测试 |
| 自定义认证与 Custom Server | Browser / MiniApp 最终 Header Hook、Browser Beacon Body Hook 与 `@tracera/protocol` | 非 Tracera 部署 | 使用同一条 Transport Pipeline，Custom 模式不要求 Tracera Key；`examples/custom-server/src/index.ts` 参考实现与独立解析测试 |
| 系统监控 | `agent/system` | 兼容 Tracera 的 Hub | 独立 WebSocket/CBOR 协议域及自身线版本；Go 测试、四目标包与校验和 |
| Suite 版本与候选组装 | 根 `VERSION`、`CHANGELOG.md` 与 `scripts/` | npm/Agent/文档发布 Consumer | 一个 Suite 版本与一个 Manifest，协议身份独立；Dirty/本地和 Clean/正式门禁 |

Browser/MiniApp 会在一次 best-effort 传输尝试前移除普通事件。原生运行时把稳定事件 ID 保存在磁盘上，只移除 Receipt 确认的 ID；这是明确的运行时可靠性差异，不是第二套事件模型。

## 主链路

每个普通事件都按同一顺序经过以下阶段：

1. 运行时解析当前 Client、Session、User、Tag、View 与 Page 上下文。
2. 内置 Collector、公共方法或插件只产生包含 `type`、`name`、`data`、可选 `attributes` 与可选 URL/Route 事实的 Candidate。公共插件 Candidate 不能包含 `occurredAt` 或任何身份。
3. 中央 Factory 写入 `eventId`、`timestamp`、`viewId` 与不可变上下文 Snapshot。
4. 采集边界规范化 URL、校验事件目录并执行字段限制。
5. `beforeEvent` 接收冻结的规范副本；其结果在进入 Buffer 前只解析和计量一次。
6. 事件进入一个按上下文分段的 FIFO，硬限制为 200 个事件与 2 MiB。
7. Flush 只从一个上下文段组装请求。不可变请求扩展、Metadata、事件与插件 Signal 都计入 240 KiB 请求限制。
8. 最终 Envelope 在 Transport 边界只解析一次。任何公共 Hook 都不能接收或改写完整 Envelope。
9. Queue Entry 被移除，平台 Transport 只执行一次有界 `fetch` 或 `wx.request` 尝试。
10. 无论 HTTP 状态或响应如何，尝试都在本地结束。Core 可有界读取严格成功 Envelope 获取公共采集策略，并在 HTTP 429/503 尊重 `Retry-After` 退避；只有已安装且订阅 Control 的插件才能选择解析自身命名的插件 Control。

采集时上下文具有最终权威。身份变化会请求 Drain 并开始新的上下文 Revision，但正确性不依赖网络时机：已经排队的事件继续绑定原始上下文。内部异步 Collector 有一条私有路径，用于保留真实开始时间和冻结上下文；因此即使小程序 HTTP 在导航后才完成，它仍归属于请求开始时的 View、Session、User 与策略。

## Collector 契约

Browser Collector 位于 `packages/browser/src/collectors`。它们只允许输出事件 Candidate 或本地诊断，只能拥有观察事实所必需的 Listener、Observer、Timer 或宿主 Patch，并且必须返回清理函数。

Collector 不得导入或访问：

- Queue 或批处理实现；
- Collect Transport、Access Key 或响应解析；
- 其他 Collector 的私有状态；
- 插件 Control 或 Artifact Upload；
- 生成的事件 ID、时间戳或身份 Metadata。

HTTP Collector 是唯一拥有 `checkRequest` 分类的 Collector。其响应 Body Reader 按需执行、受 Content-Type 限制，最大读取 64 KiB；最多并发 20 个分类。Browser 与微信小程序/小游戏共享同一个有界结果规范化器与诊断词汇。错误、超时或无效 Hook 结果会回退到文档定义的事实分类器，不丢弃 HTTP 事实，也不改变宿主请求 Promise 或回调。

微信小程序/小游戏使用相同的 Candidate-to-Transport Pipeline。它的 `wx.request` Observer 与 `wx.request` Collect Transport 是不同模块，因此观察应用请求不会误拦截 SDK 发送。

## 侧链

三项能力有意不进入普通队列：

- `page_end` 复用中央事件 Factory 与 `beforeEvent`。导航、Session Reset 与 Destroy 使用普通队列；`pagehide` 发送一个严格有界 Beacon。两条路径都不重试，也不接收 Control。
- 录屏先让 `beforeEvent` 接受错误，再经过 Ticket、Upload 与 Complete 边界。不重新执行 Hook 即可附加已提交引用，Upload 始终绑定事件的采集时 Session。
- PageSpy 通过带命名空间的 Collect Signal 交换 Presence 与 Activation。它只发送一次初始发现 Collect；重复 Presence 附着于真实遥测而不是轮询。Control 是可选响应能力，不是 ACK。

这些侧链不能成为普通事件的兜底 Transport。

## 插件契约

`client.use()` 安装一个同步、有名称且 `apiVersion: 1` 的插件。插件可以上报 Candidate、请求 Flush、设置一个带命名空间的有界 Signal、观察自身 Control 与生命周期，或注册官方有界错误附件 Provider。它不能读取 Access Key、Buffer、Transport Body、宿主 Patch 或其他插件状态。

导入官方插件没有运行时副作用。PageSpy 只在获得有效一次性 Ticket 后加载上游，并明确继承上游运行时的 CSP 限制。录屏只在 `use` 后加载 rrweb，在字节预算内保留规范 Replay Data JSON 原文，并保留完整回放基线。Core 不依赖任何一个上游。

## 变更顺序与审查门禁

影响采集或发送的改动必须按以下顺序实施与审查：

1. 线契约变化时，先更新公共协议与严格解析器；
2. 更新共享 Candidate/Context/Queue/Batch Pipeline；
3. 更新平台 Transport 适配器；
4. 更新各个 Collector 或插件；
5. 只有线契约变化时，才更新 Tracera Consumer、存储、查询与 Admin；
6. 在同一变更中更新测试、参考实现与文档；
7. 构建并检查真实 tarball，再运行隔离的 Tracera tarball 联调。

架构测试执行高价值导入与所有权规则。Collector 专属能力不得创建第二个 Buffer、Sender、Event Factory、Identity Snapshot、Retry Path 或 Delivery State Machine。平台 Transport 是内部适配器，测试可以注入；应用配置不能替换规范传输链路。

## 系统 Agent 边界

`agent/system` 共享 Suite 仓库与发布版本，但不共享应用 Pipeline。它拥有出站 WebSocket/CBOR 协议、连接配置、Fingerprint、Challenge、Command 与宿主采样。其线版本和上游 Beszel 来源是显式独立身份。应用 SDK 包绝不导入 Agent 代码，Agent 代码也绝不导入 npm、Browser、Admin、Hub 实现或数据库代码。
