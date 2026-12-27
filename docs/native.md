# 原生可靠性与调试制品

## 持久发送

Apple（iOS）与 Android 原生事实使用一个磁盘 Outbox。最多保存 1,000 个事件、20 MiB 普通事实与 64 MiB Crash 类证据。普通事实 24 小时后过期；Crash、ANR 与 Hang 事实保留七天。网络错误、限流与服务暂时不可用不限次数，按一分钟到六小时的指数退避和有界 Jitter 重试，直到送达或过期；只有服务端以 HTTP 400/422 拒绝请求，或本地批次无法通过校验时才计数，满十次后删除并计入 `OUTBOX_TERMINAL_ATTEMPTS`。同一批失败的 Item 共用一个 Jitter 并同时到期，服务端返回 `Retry-After` 时不会早于该时间重试，期间新采集的事件也一起等待。文件仅 Owner 可读写，每个 Item 带校验和：单个损坏的 Item 会被删除并计入 `OUTBOX_CORRUPT`；整个数据库损坏时改名隔离为 `quarantine.sqlite3`，重建空库并计入 `OUTBOX_QUARANTINED`，不影响应用启动与后续采集。

原生 Client 会周期发送到期 Item，并在平台进入后台时 Flush。公共批次大小与间隔输入都有边界。显式 Flush 按采集时 Client/Session/Policy 上下文遍历，而不是在第一个上下文后停止，直到队列清空或达到 15 秒/200 批安全边界。Transport 失败会结束本次 Flush，只把已尝试 ID 移入 Backoff；后续 Timer、后台切换或显式 Flush 会处理其他到期工作。

持久 Collect 请求声明 `delivery.schemaVersion`、`batchId` 与严格按请求顺序排列的事件 ID。响应必须包含匹配的四态 `deliveryReceipt`（`acceptedEventIds`、`duplicateEventIds`、`skippedUnsupportedEventIds`、`rejectedInvalidEventIds`）。终态 ID 会被移除且绝不重试；Receipt 缺失、格式错误或不匹配均为失败尝试，不等同 best-effort 成功、聚合完成或符号化完成。

Receipt 独立生效：`collectionPolicy` 或 `pluginControls` 缺失、非法时，已确认的事件照常出队，SDK 继续使用上一份有效策略，并记录 `COLLECTION_POLICY_REJECTED` 或 `PLUGIN_CONTROLS_REJECTED`。SDK 拒绝跟随重定向，避免把鉴权 Header 带到其他域名。

## 隐私退出

- `optOut()` 立即停止采集、取消进行中的请求、卸载原生 Crash Handler，并删除本机全部未上报数据：Outbox（含隔离库）、面包屑、崩溃现场与待处理的崩溃记录。已经到达服务端的批次无法撤回。
- `optIn()` 恢复采集并重新安装 Crash Handler，此前删除的数据不会恢复。
- 以 `initialOptOut` 启动时只暂停：不采集、不上报、不安装 Crash Handler，也不删除上次运行留下的数据；随后调用 `optIn()` 会继续发送，调用 `optOut()` 会全部删除。

## Crash 边界

Apple（静态 KSCrash / C Handler）与 Android（16 KB 页对齐 C++ Handler）在崩溃路径严格只执行 async-signal-safe 的固定大小写入、截断与同步，不分配 JSON、不执行网络 I/O、不调用 Hook，也不调用用户回调：
- Android Native 崩溃路径绝不调用非信号安全的 `dl_iterate_phdr()`，改为在初始化期按 App `.so` 优先顺序缓存镜像表，崩溃期使用纯 syscall 读取 `/proc/self/maps` 仅补全栈帧命中的 VMA 与 ELF Build ID，避免在 `dlopen` 期间死锁；Java/ANR 栈帧统一保留标准 `    at ` 前缀以确保服务端 ProGuard 精准还原。
- Apple iOS 卡顿（App Hang）采栈严格在纯 C 栈上静态缓冲中完成 `thread_suspend -> 上下文/FP 展开 -> thread_resume`，在恢复主线程后再进行对象分配与地址归一化，避免死锁。SDK 不推断前台内存不足退出（FOOM），也不为其产生事件。
- 原生面包屑使用独立的轻量环形/追加存储，与包含 `binaryImages` 的崩溃 sidecar 物理拆分，避免每条面包屑重写整文件造成 I/O 放大。

下一次安全启动会把 Record 转换成普通 V2 事件并写入 Outbox（支持 Gzip 压缩发送与 `Retry-After` 退避）。Java/Kotlin 未捕获异常使用单独的链式 Handler。iOS Hang 与 Android ANR Watchdog 均有界并受限流控制。

恢复时遵循以下规则：

- 新进程启动后，先把上一进程的现场改名隔离，再安装任何会写现场的集成。只有 `crashReportId` 与崩溃记录一致的现场才会被采用；现场中的空字段保持为空，不会用当前用户或标签补齐。
- 只附带堆栈引用到的 `binaryImages`。事件仍超过 64 KiB 时，依次裁剪面包屑、非崩溃线程、堆栈文本与末尾栈帧。
- Android 的 `REASON_LOW_MEMORY` 是系统回收内存，不是应用崩溃，不会上报为 `native_crash`，也不计入崩溃率。
- 卡顿检测使用单调时钟。检测线程自身也被挂起时（设备休眠、进程冻结），放弃本次判断。

Record 包含 Signal、Fault Address 与架构 Program Counter。该 Program Counter 会变成一个有界原生 Frame；只有匹配 Build 级 Artifact 成功解析后才展示为 Symbol。固定符号化测试使用真实 dSYM/DWARF 与 ELF 工具，以及确定性 Mapping 与 Source Map Fixture。Apple 验收链还会构建真实 dSYM，使用发布 CLI 创建 Manifest，针对严格 Receiver 完成 Ticket → PUT → Complete，校验携带同一 Debug Artifact ID 的 Crash 事件，并解析已知 Frame。

## 调试制品与符号上传（`TRACERA_SYMBOL_KEY`）

所有符号与 Source Map 上传均使用独立的项目级符号密钥 `TRACERA_SYMBOL_KEY`（格式 `sym_...`，通过 `x-tracera-symbol-key` Header 传递，在 Admin 应用详情一次性生成、可轮换与吊销，不复用前端公开 `accessKey`），经由三步流式接口完成：

1. `POST {serverUrl}/symbols/upload-tickets`（申请票据，声明 `kind`、`debugId`、`expectedSizeBytes`、`sha256`）
2. `PUT {serverUrl}/symbols/uploads/:ticketId`（流式上传 `application/zip`，压缩后上限 **200 MiB**）
3. `POST {serverUrl}/symbols/uploads/:ticketId/complete`（提交 Manifest 并获得不可变 `committed` 回执；重复提交异摘要返回 `409 SYMBOL_ARTIFACT_IMMUTABLE`）

### CLI 职责分工：`tracera-cli.mjs` 与 `tracera-artifacts`

Tracera 提供两个职责互不重叠的 CLI，各自面向不同构建宿主与制品形态：

| 维度 | Node CLI（`tools/tracera-cli.mjs`） | Go 二进制（`tracera-artifacts`，源码 `cli/artifacts`） |
| --- | --- | --- |
| 运行环境 | Node.js 22+ 零外部依赖脚本，适合前端 CI 与开发者本机 | 独立静态编译二进制（无需 Node 运行时），适合 Xcode / Gradle 与原生 CI Runner |
| 子命令 | `symbols upload`、`release-check`、`verify`、`mcp init` | `manifest`、`upload`、`version` |
| 符号与制品范围 | Web / H5 / 微信小程序与小游戏 JS Source Map（调用 `tools/tracera-sourcemaps.mjs`，支持 `debugId` 清单校验与回执后 `--strip`） | iOS dSYM（`dsym`，Mach-O UUID + arch）、Android R8/ProGuard Mapping（`proguard`，`mappingId`）、Android Native ELF（`elf`，build-id + ABI）及独立大符号归档（最多 2,000 文件、压缩后上限 **200 MiB**、流式无总传输超时） |
| 非符号能力 | CI 发版对比门禁（`/api/ci/versions/compare`）、只读 V2 接入连通探针（`/api/collect-verify`）、本地 IDE MCP 配置与 Skills 安装 | 无（专注符号 Manifest 打包与流式上传） |
| 鉴权凭据 | `symbols upload`：`TRACERA_SYMBOL_KEY`；`release-check`：`TRACERA_PAT`；`verify`：`TRACERA_ACCESS_KEY`；`mcp init`：写入 `TRACERA_PAT` 环境变量引用（Cursor 使用 `${env:TRACERA_PAT}`） | 仅 `TRACERA_SYMBOL_KEY`（`sym_...`，经 `X-Tracera-Symbol-Key` 传递），不接受 `accessKey` 或 PAT |

**选型规则**：

- Web / 小程序构建上传 Source Map、执行 CI 发版门禁、验证接入或初始化本地 MCP/Skills，统一使用 `node tools/tracera-cli.mjs`。
- iOS / Android 原生符号打包上传（含 `integrations/apple` Xcode 与 `integrations/android` Gradle 钩子）以及需无总超时流式传输的大体积符号归档，统一使用 `tracera-artifacts`（`tracera-cli.mjs symbols upload --native` 会直接拒绝并提示改用 `tracera-artifacts`）。

### 原生符号 CLI（`tracera-artifacts`）

`tracera-artifacts` 负责 dSYM（Mach-O UUID + arch）、R8/ProGuard Mapping（`mappingId`）与 Android 原生 Symbol（ELF build-id + ABI）的打包与上传。单次归档最多遍历 2,000 个普通文件、压缩后上限 200 MiB，使用安全的相对 POSIX 路径、流式临时 ZIP 与连接/响应头超时。`integrations/` 中的 Xcode 与 Gradle 集成直接读取 `TRACERA_SYMBOL_KEY` 并调用该 CLI，不重复实现上传。

### JS Source Map 构建插件与 SRI 安全钩子（`tools/tracera-sourcemaps.mjs`）

Web、H5（含 UniApp H5 / Taro H5）与微信小程序/小游戏（含 UniApp `mp-weixin` / Taro `weapp`）可使用零依赖工具 `tools/tracera-sourcemaps.mjs`，同时支持 **Vite、Rollup、Webpack 与 esbuild**：

- **SRI 与内容哈希之前注入 `debugId`**：在 `renderChunk`（post）+ `generateBundle`（pre）/ Webpack `processAssets`（stage 510，早于 `OPTIMIZE_HASH` 2500）/ esbuild `onEnd`（支持 `write: false`）阶段，将同一确定性 UUID `debugId` 成对注入 JS Bundle（写入 `globalThis.__TRACERA_DEBUG_IDS__`、`globalThis._debugIds` 与 `//# debugId=<uuid>`）与对应 `.map`（`"debugId": "<uuid>"`），并输出逐 chunk 清单 `tracera-debug-id-manifest.json`（映射 `bundlePath -> { debugId, mapFile }`）。由于注入发生在 chunk 哈希与 Subresource Integrity（SRI）计算之前，不会破坏浏览器 SRI 校验。`--strip-comment` 是例外：它在构建后删除脚本末尾的 `sourceMappingURL` 注释，会使已经写入页面的 SRI 摘要失效，启用 SRI 时不要使用。
- **标识跟随源码**：`debugId` 由产物代码与原始源码共同决定，相同构建得到相同标识，只改注释也会得到新标识。多个入口、格式或多次构建写入同一目录时，清单会合并。
- **上传并安全剥离公开 `.map`**：CI 构建后运行 CLI 上传，仅在收到服务端不可变 `committed` 回执后才通过 `--strip` 删除构建目录中的公开 `.map` 文件；若遇到 `409 SYMBOL_ARTIFACT_IMMUTABLE`（同名版本已绑定不同摘要）或网络/校验错误，CLI 立即以非零退出码硬失败并完整保留 `.map` 文件，防止用不匹配的制品覆盖生产构建或丢失排障符号。目录中存在清单未收录的脚本 `.map` 时会在上传前失败并列出文件，避免它们随产物公开。带密钥的请求不跟随重定向，请直接填写最终地址。JS/小程序离线交付 ZIP 中已随包打包 `tools/tracera-cli.mjs`、`tools/tracera-sourcemaps.mjs` 与 `skills/`。

```ts
// vite.config.ts
import { traceraViteSourceMapsPlugin } from "./tools/tracera-sourcemaps.mjs";

export default {
  build: { sourcemap: true },
  plugins: [traceraViteSourceMapsPlugin()],
};
```

```bash
# 推荐：通过统一 CLI 上传 Web/小程序 Source Map（内置 debugId 校验与上传后 --strip）
TRACERA_SYMBOL_KEY=sym_your_project_symbol_key \
  node tools/tracera-cli.mjs symbols upload \
  --server-url https://tracera.example.com/api \
  --dir dist \
  --release 1.0.0 \
  --strip

# CI 发版对比门禁（使用个人访问令牌 TRACERA_PAT，返回确定性 JSON 与退出码）
TRACERA_PAT=trp_your_readonly_pat \
  node tools/tracera-cli.mjs release-check \
  --server-url https://tracera.example.com/api \
  --project-id <projectId> \
  --baseline 1.0.0 \
  --target 1.0.1 \
  --json

# 生成本地 IDE MCP 配置并可选安装 Skills（codex 输出 TOML 片段，请自行粘贴到 ~/.codex/config.toml）
node tools/tracera-cli.mjs mcp init \
  --client cursor \
  --server-url https://tracera.example.com/api
```

`release-check` 的阈值只接受非负数（`0.01`，不是 `1%`）；阈值无效、响应缺少判定所需字段或带有事件却没有错误率时，一律不放行。`--strip`、`--strip-comment` 与 `--json` 只接受无值、`true` 或 `false`。

CLI `--server-url` 与 SDK 使用同一个应用 API Root，兼容填写基础站点地址（如 `https://tracera.example.com`）或显式 `/api` 后缀（如 `https://tracera.example.com/api`），工具与 SDK 均会自动归一化；CLI 绝不记录 `TRACERA_SYMBOL_KEY`、Ticket Token、完整 Header 或敏感绝对构建路径。

Raw Address、Symbolicating、Missing Artifact、Identity Mismatch 与 Symbolization Failure 是不同状态。兼容服务端在 Application/Build/Debug Artifact Identity 不匹配时必须按失败关闭，绝不能从其他 Build 猜测可读 Stack。

## iOS 生命周期、SwiftUI 与 `TraceraURLSession` 接入参考

- **自动冷/热启动耗时**：开启默认 `enableLifecycleIntegration: true` 后，首次进入 `UIApplication.didBecomeActiveNotification` 会基于 Darwin `kinfo_proc.p_starttime` 自动上报 `performance/app_start`（`startKind: "cold"`），并自动过滤 iOS 预热启动（`ActivePrewarm=1`）与超过 60 秒的后台拉起；后续前后台切换自动上报 `startKind: "warm"`。
- **SwiftUI 屏幕采集**：在视图上挂载 `.traceraScreen("Home", name: "首页")`（默认解析进程内活动 `TraceraClient`，也可显式传入 `client:`），内部通过令牌匹配防重叠转场误关闭，并兼容 Session 轮换。
- **`TraceraURLSession` 网络封装**：支持 `TraceraURLSession(client:session:)` 复用宿主已有 `URLSession`（如 `URLSession.shared` 或自定义连接池，`invalidateAndCancel()` 绝不销毁调用方持有的会话），并提供 `data(for:)`、`upload(for:from:)`、`upload(for:fromFile:)` 与流式 `bytes(for:)`（SSE，收到响应头即上报 HTTP 事实而不缓冲或篡改字节流）。

```swift
import SwiftUI
import Tracera

// 复用宿主 URLSession，覆盖普通请求、文件上传与 SSE 流式响应
let http = TraceraURLSession(client: client, session: .shared)
let (bytes, response) = try await http.bytes(for: sseRequest)

// SwiftUI 屏幕追踪
struct HomeView: View {
    var body: some View {
        Text("Home").traceraScreen("Home", name: "首页")
    }
}
```
