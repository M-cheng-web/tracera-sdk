# Tracera SDK

Tracera SDK 是 **Tracera** 自部署全栈监控平台的官方端侧开源仓库，统一维护 5 端应用遥测 SDK、4 平台 Go 主机监控 Agent、符号化与 CI 工具链、MCP 排障 Skills 与公开 V2 遥测协议。

本项目同时服务两条定位清晰的路径：

1. **第一优先级 · 接入自部署 Tracera（推荐）**：以极简默认配置（`serverUrl + accessKey`）开箱即用，与 Tracera 服务端无缝衔接聚合指标、源码还原、Session 诊断、录屏/PageSpy 现场排查、统一告警与 AI 诊断闭环。
2. **通用协议扩展 · 对接自建服务端（Custom Server）**：应用采集层完全基于平台中立的公开 Collect V2 协议与无 DOM 依赖的 `@tracera/protocol` 严格解析器。开发者可开启 `authentication: "custom"`，基于公开协议与符合性夹具编写自己的接收端，不被单一后端锁定（本仓库专注端侧采集、符号工具与线协议契约，不包含服务端持久化、聚合、Admin、PageSpy Relay、License 或 AI 能力）。

> **当前阶段与交付方式**：仓库当前处于 `v1.0.0` 正式发布前的公开源码与审计阶段。本项目不发布到 npm Registry；正式离线交付 ZIP（5 端 SDK + 4 平台 Agent，每包均含自包含制品与配套 `SKILL.md`）将随 Tracera 1.0 同步发布于 [M-cheng-web/tracera-release](https://github.com/M-cheng-web/tracera-release)，当前也可直接在本仓库本地构建 `.tgz` 或离线候选包。

---

## 核心工程特性

- **零宿主侵入与安全默认**：严守不篡改 `fetch`/`wx.request` 返回值与 Promise 链、先比较再恢复（compare-before-restore）、公开 API 永不向宿主抛未捕获异常、JS Source Map `debugId` 在 SRI 与内容哈希之前注入；支持 `optOut: true` 隐私同意前静默启动与 `clearUser()` 跨标签页防串号会话轮换。
- **严格有界与清晰边界**：事件体积、队列容量、面包屑（30 条）、录屏缓冲、自定义扩展与控制面响应全部设硬上限；单一主链路 `capture → context → beforeEvent → buffer → batch → transport`，不存在隐藏重试兜底或无界内存增长。
- **按端区分真实可靠性模型**：Web、H5 与微信小程序/小游戏采用轻量 best-effort 发送（各端压缩、退避与重试差异见[发送与重试](./docs/operations.md#发送与重试)）；iOS（精简 MIT `KSCrash` + `PrivacyInfo.xcprivacy`）与 Android（精简 MIT `xCrash`，Docker NDK r28 实编 4 ABI 16KB 页对齐 AAR）采用严格四态 `deliveryReceipt` 驱动的 SQLite WAL 持久 Outbox。
- **独立 Go 主机监控 Agent（`agent/system`）**：独立于应用 Collect 协议域，纯出站 HTTPS/WSS + 双 32 字节随机数 Ed25519 挑战 + 私有 CA + 双向宽容 1.x 协议，覆盖主机资源、Docker 容器脱敏实时日志与 OOM/异常退出崩溃遗言。

---

## 两条接入路径

### 路径 1：接入自部署 Tracera（默认 / 第一优先级）

在 Tracera Admin 创建应用并取得 `serverUrl + accessKey` 后，直接初始化对应端主包（全 Web 框架均直接使用 `@tracera/browser`，无需额外框架包装包）：

```ts
import { createTracera } from "@tracera/browser";

const tracera = createTracera({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "your-public-collect-key",
  environment: "production",
  appVersion: "1.0.0",
});
```

### 路径 2：基于公开 V2 协议对接自建服务端（Custom Server）

客户端关闭 Tracera 默认密钥校验并按需通过窄边界 Hook 附加认证头或 Beacon 扩展，服务端直接使用 `@tracera/protocol` 严格解析器验证并接纳输入：

```ts
// 客户端：显式切换 custom 认证模式
import { createTracera } from "@tracera/browser";

const tracera = createTracera({
  serverUrl: "https://collector.example.com/api",
  authentication: "custom",
  requestExtensions: { deployment: "self-hosted" },
  hooks: {
    resolveRequestHeaders: ({ defaultHeaders }) => ({
      ...defaultHeaders,
      authorization: "Bearer <your-token>",
    }),
  },
});
```

```ts
// 服务端（Node.js）：使用 @tracera/protocol 解析与校验，单个无效事件不影响同批其他事件
import { parseBeaconRequest, parseCollectRequestTolerant } from "@tracera/protocol";

// readCollectBody 负责有上限的 gzip 解压，实现见 examples/custom-server
const batch = parseCollectRequestTolerant(await readCollectBody(request));
// 按自身持久化、鉴权与限流策略处理 batch.meta 与 batch.events，再返回 deliveryReceipt
```

完整协议约束、Receipt/Artifact 边界与可运行参考实现见 [实现兼容服务端](./docs/server.md)、[examples/custom-server](./examples/custom-server) 与 [设计背景](./docs/design-principles.md)。

---

## 按任务导航

| 目标 | 入口文档 | 负责内容 |
| --- | --- | --- |
| 选择端运行域与确认证据等级 | [平台选择](./docs/platforms.md) | 5 端应用主包、运行域映射与实测/编译证据等级 |
| Web / H5 / Vue / React / Electron Renderer | [应用 SDK 开始使用](./docs/guide.md) | 离线安装、初始化、采集策略、`/api/collect-verify` 自检与生命周期 |
| Web 框架、UniApp / Taro 与微信小程序/小游戏 | [框架与运行时](./docs/frameworks.md) | 各框架路由/错误接线、UniApp/Taro 复用边界、`wrapRequest` 与销毁规范 |
| PageSpy 与录屏插件 | [可选插件](./docs/plugins.md) | 按需 `client.use()` 安装、隐私脱敏、CSP 与字节预算 |
| iOS / Android 原生接入与符号上传 | [原生可靠性与调试制品](./docs/native.md) | SPM / AAR 接入、SQLite Outbox、dSYM / ProGuard / ELF / Source Map 上传 |
| 实现协议兼容自建服务端（Custom Server） | [实现兼容服务端](./docs/server.md) | `@tracera/protocol` 严格解析、Beacon/Artifact 边界与 `examples/custom-server` |
| 线协议规范与完整 API 参考 | [协议 V2](./docs/protocol.md) / [Client API](./docs/api.md) | 完整 `TraceraOptions`、事件目录、限制与 `protocol/` 符合性夹具 |
| 架构所有权与设计取舍 | [Pipeline 架构](./docs/architecture.md) / [设计背景](./docs/design-principles.md) | 主链路、Collector/插件边界与 Tracera 优先 / 可移植取舍 |
| Linux / macOS / Windows 主机监控 | [系统 Agent](./agent/system/README.md) | 安装、验证、能力前置条件、无感升级、卸载与排障 |
| AI 编码助手只读 MCP 排障与发版验收 | [tracera-fix](./skills/tracera-fix/SKILL.md) / [tracera-release-check](./skills/tracera-release-check/SKILL.md) / [tracera-user-trace](./skills/tracera-user-trace/SKILL.md) | Claude Code / Cursor / Codex 通过 PAT 接入 `POST /api/mcp` 定位线上问题与版本对比（严守三监控域默认隔离） |
| 统一开发与 CI CLI | `tools/tracera-cli.mjs` | Source Map 上传（`symbols upload`）、CI 发版对比（`release-check`）、探针（`verify`）与 MCP 初始化（`mcp init`） |

完整纯 Markdown 文档目录见 [docs/index.md](./docs/index.md)。

---

## 包与制品目录

- `@tracera/protocol`（`packages/protocol`）& `protocol/`：无 DOM 依赖的 V2 严格解析器、JSON Schema、事件目录、限制与语言中立符合性 Fixture
- `@tracera/browser`（`packages/browser`）：Web / H5 / 主流前端框架与 Electron Renderer 零侵入运行时
- `@tracera/plugin-page-spy`（`packages/plugin-page-spy`，交付为 `@tracera/browser/page-spy`）：按需动态加载的 PageSpy 远程调试插件（内置默认脱敏）
- `@tracera/plugin-record-screen`（`packages/plugin-record-screen`，交付为 `@tracera/browser/record-screen`）：按需加载的压缩录屏插件（默认关闭 Canvas 劫持）
- `@tracera/wechat-miniapp`（`packages/wechat-miniapp`）：微信小程序（`createTraceraWeChatMiniApp`，同时支持 UniApp `mp-weixin` 与 Taro `weapp`）与微信小游戏（`createTraceraWeChatMiniGame`）运行时
- `native/apple`：Swift Package / CocoaPods 产品 `Tracera`（内置精简 MIT `KSCrash`、`PrivacyInfo.xcprivacy` 与 `LICENSE-APSL-2.0`）
- `native/android`：Maven `io.tracera:tracera-android`（内置精简 MIT `xCrash`、4 ABI 16KB 页对齐 AAR）
- `tools/tracera-cli.mjs`、`tools/tracera-sourcemaps.mjs` & `cli/artifacts`：零依赖 Node 开发/CI CLI、SRI 兼容 Sourcemap `debugId` 插件与静态 Go 原生符号上传工具（最高 200 MiB）
- `agent/system`：4 平台 Go 主机监控 Agent `tracera-agent`（`linux-amd64`、`linux-arm64`、`darwin-arm64`、`windows-amd64`）
- `skills/`：5 个规范 Skill 模板（`application-sdk`、`system-agent`、`tracera-fix`、`tracera-release-check`、`tracera-user-trace`）

---

## 独立构建与验证

环境要求：Node.js `>=22.22.2 <23`（推荐 `22.23.1`，见 `.nvmrc`）、pnpm `10.28.2`，运行 Go 测试需本地 Go `1.27.5` 或 Docker。全部 JS/TS 包、协议校验、三浏览器宿主语义、零依赖自建服务端参考与 Go 模块均可完全脱离私有服务端仓库独立构建和验证：

```bash
pnpm install --frozen-lockfile
pnpm check:js       # 安全审计、版本校验、Lint、Typecheck、构建、单测、三浏览器语义、确定性打包与体积校验
pnpm agent:test     # Go 主机监控 Agent 测试
pnpm artifacts:test # Go 原生符号 CLI 测试
pnpm check:native   # 原生符号 CLI 与 iOS/Android 离线候选构建及消费者校验
```

如需本地产出离线 `.tgz` 或目标交付 ZIP，可执行 `pnpm pack:candidate` 或 `pnpm delivery:candidate`（自动执行 `npm` + `pnpm` 双离线安装验证），详见[发布手册](./docs/releasing.md)与[实现兼容服务端](./docs/server.md)。

---

## 许可与第三方归属

除 [NOTICE](./NOTICE)、[native/apple/NOTICE](./native/apple/NOTICE)（含 [LICENSE-APSL-2.0](./native/apple/LICENSE-APSL-2.0)）与 [native/android/NOTICE](./native/android/NOTICE) 中列明的第三方开源组件（含 MIT 与 Apple APSL-2.0 归属声明）外，本项目采用 [Apache-2.0 License](./LICENSE)。安全漏洞披露请遵循 [SECURITY.md](./SECURITY.md)。
