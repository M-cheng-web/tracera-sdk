# Tracera SDK

Tracera SDK 是应用遥测 SDK、原生持久采集内核、Debug Artifact / Sourcemap CLI 与系统监控 Agent 的统一公开源码仓库。所有应用 SDK 只采集客观事实并遵守平台中立的 V2 公共协议（Tolerant Reader 双向宽容）；Web 与小程序使用 best-effort 发送，iOS 与 Android 原生侧使用严格 Receipt 驱动的有界持久 SQLite WAL Outbox。业务指标、License、服务端持久化、聚合和管理能力属于服务端。

> 完整 6 端应用交付包含：`browser`（Web / H5 / 主流前端框架 / Electron Renderer）、`uniapp`、`wechat-miniapp`、`wechat-minigame`、`ios`（精简 MIT `KSCrash` + `PrivacyInfo.xcprivacy`）、`android`（精简 MIT `xCrash`，Docker NDK r28 实编 4 ABI 16KB 页对齐 AAR）；4 平台 Go 主机 Agent 包含 `linux-amd64`、`linux-arm64`、`darwin-arm64`、`windows-amd64`。准确能力边界与证据等级见[平台选择](./docs/platforms.md)。

## 按任务开始

| 目标 | 从这里开始 | 文档负责的内容 |
| --- | --- | --- |
| Web / H5 / Vue / React / Electron Renderer | [应用 SDK 开始使用](./docs/guide.md) | 安装、初始化、接入参数、`/api/collect-verify` 自检与生命周期 |
| 框架组合与 UniApp / 微信小程序 / 微信小游戏 | [框架与运行时](./docs/frameworks.md) | 完整安装组合、宿主生命周期、路由与销毁 |
| PageSpy 与录屏插件 | [插件](./docs/plugins.md) | 安装、启用、隐私、CSP 与资源边界 |
| iOS / Android 原生接入与符号上传 | [原生接入](./docs/native.md) | SPM / AAR 接入、dSYM / ProGuard / ELF 符号上传 |
| Linux、macOS 或 Windows 主机监控 | [系统 Agent](./agent/system/README.md) | 下载、安装、验证、能力前置条件、升级、卸载与排障 |
| AI 编码助手只读 MCP 排障与用户追踪 | [tracera-fix](./skills/tracera-fix/SKILL.md) / [tracera-release-check](./skills/tracera-release-check/SKILL.md) / [tracera-user-trace](./skills/tracera-user-trace/SKILL.md) | Claude Code / Cursor / Codex 通过 PAT 连接 `POST /api/mcp` 定位线上异常、发版验收与单用户排查（严守三域默认隔离） |
| 统一开发与 CI CLI | `tools/tracera-cli.mjs` | Source Map 上传（`symbols upload`）、CI 发版对比门禁（`release-check`）、接入探针（`verify`）与 MCP 一键初始化（`mcp init`） |
| 选择端运行域与确认证据等级 | [平台选择](./docs/platforms.md) | 主应用包、5 运行域映射与不支持边界 |

正常接入自部署 Tracera 时，先在 Admin 创建应用或主机取得 `serverUrl + accessKey`（及可选符号密钥 `sym_...`），再选择上表唯一对应的端侧路径。Admin 展示服务端实际收到的事实；本仓库负责端侧接入与能力边界。

## 包与制品目录

- `@tracera/protocol`：共享 V2 Schema、事件目录、限制与符合性 Fixture
- `@tracera/browser`：Web / H5 / 主流浏览器框架与 Electron Renderer 零侵入运行时
- `@tracera/plugin-page-spy`：按需加载的 PageSpy 远程调试插件（仅限 `admin`）
- `@tracera/plugin-record-screen`：按需加载的压缩录屏插件（默认关闭 Canvas 劫持）
- `@tracera/uniapp`：UniApp 多端适配包（按 H5/小程序/App 分别建应用隔离基线）
- `@tracera/wechat-miniapp`：微信小程序与微信小游戏运行时（复用内部 `miniapp-core`）
- `native/apple`：Swift Package / CocoaPods 产品 `Tracera`（内置精简 MIT `KSCrash`）
- `native/android`：Maven `io.tracera:tracera-android`（内置精简 MIT `xCrash`、4 ABI 16KB 对齐 AAR）
- `tools/tracera-cli.mjs`、`tools/tracera-sourcemaps.mjs` & `cli/artifacts`：统一 Node 开发/CI CLI、SRI 兼容 Sourcemap `debugId` 注入与 200 MiB 原生符号上传工具
- `agent/system`：4 平台 Go 主机监控 Agent `tracera-agent`（独立协议域，纯出站 HTTPS/WSS + 私有 CA + 双向宽容）

完整文档位于 [docs/](./docs/index.md)（纯 Markdown 源码权威，供仓库原生阅读并由 Tracera 官网与站内 AI 知识库统一消费）。日常验证使用 `pnpm check:js` 与 `pnpm agent:test`；正式交付打包遵循[发布手册](./docs/releasing.md)。

`skills/` 保存 `application-sdk`、`system-agent`、`tracera-fix`、`tracera-release-check` 与 `tracera-user-trace` 五个规范 Skill 模板（三个 MCP 排障 Skill 均严守前端/主机/指标与日志三监控域默认隔离边界）。构建器按具体 SDK 运行端或 Agent OS/架构生成专属 `SKILL.md`，并与唯一离线自包含制品组成恰好 2 个文件的客户交付 ZIP（6 SDK ZIP + 4 Agent ZIP）。

## 独立验证与本地联调示例

本仓库全部 JS/TS 包、协议校验与 Go 系统 Agent 均可独立构建和验证，不依赖服务端私有仓库：

```bash
pnpm check:js
pnpm agent:test
```

如需运行全栈本地联调示例（默认指向 `http://127.0.0.1:7010/api`），请先启动 Tracera 服务端，再在本仓库运行 `pnpm dev`，完整地址与操作顺序见[本地示例](./docs/examples.md)。

除 [NOTICE](./NOTICE)、[native/apple/NOTICE](./native/apple/NOTICE)（含 [LICENSE-APSL-2.0](./native/apple/LICENSE-APSL-2.0)）与 [native/android/NOTICE](./native/android/NOTICE) 中列明的第三方开源组件（含 MIT 与 Apple APSL-2.0 归属声明）外，本项目采用 [Apache-2.0 License](./LICENSE)。
