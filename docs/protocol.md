# 公共应用遥测协议 V2

`@tracera/protocol` 是不依赖 DOM 的严格运行时契约。严格 Parser 会拒绝未知字段、无效组合、超过 JSON 深度/Key/Array/Byte 限制的内容，以及旧 Schema Version。仅有 Type 无法校验不可信输入。服务端接收批次时使用 `parseCollectRequestTolerant`：Envelope 仍严格校验，单个无效或未知事件单独列出，不影响同批其他事件。

1.0 的枚举与字段是封闭集合，旧版服务端会拒绝它不认识的值。新增枚举值或字段时，必须先升级服务端，再发布会使用它们的 SDK。

## Collect

`POST {serverUrl}/collect` 使用 `application/json`（常驻非卸载路径在支持端达到体积阈值 >= 2 KiB 时支持 `Content-Encoding: gzip`）、`credentials: omit`、`redirect: error`、`cache: no-store` 与 `referrerPolicy: no-referrer`。Tracera 认证默认增加 `x-tracera-access-key`。该 Header 是 Tracera 集成默认值，不是公共 Body 协议的必需字段；显式 Custom Server 模式可以通过最终 Header Hook 省略或替换它。

```ts
type CollectRequestV2 = {
  schemaVersion: 2;
  meta: {
    sentAt: number;
    sdkName: string;
    sdkVersion: string;
    runtimePlatform:
      | "web"
      | "ios"
      | "android"
      | "wechat_miniapp"
      | "wechat_minigame";
    framework?: string;
    sessionId: string;
    clientId: string;
    userId?: string;
    userName?: string;
    environment?: string;
    appVersion?: string;
    deviceType?: string;
    deviceModel?: string;
    os?: string;
    browserType?: string;
    networkType?: string;
    screenWidth?: number;
    screenHeight?: number;
    tags?: JsonObject;
    attribution?: {
      source: string;
      medium?: string;
      campaign?: string;
      content?: string;
      term?: string;
    };
    collectionPolicy?: {
      appliedRevision: number;
      detailSessionSelected: boolean;
      detailSessionSampleRate: number;
      localLocks: number;
    };
    build?: {
      applicationId: string;
      applicationVersion: string;
      buildNumber: string;
      debugArtifactId?: string;
      nativeArchitecture?: string;
      imageIds?: string[];
    };
  };
  events: CollectEventV2[];
  pluginSignals?: Record<string, JsonObject>;
  extensions?: JsonObject;
  delivery?: {
    schemaVersion: 1;
    batchId: string;
    eventIds: string[]; // 严格事件顺序
  };
};
```

事件只包含 `eventId`、`timestamp`、`type`、`name`、可选页面事实 `pageUrl`、`viewId`、`route` 与 `pageIdentity`、严格 `data`、可选 `attributes`，以及仅错误可用的 `attachments`。Page View 或 Page End 必须有真实 `viewId`，并且 `pageUrl` 或 `route` 至少存在一个；其他事实可以省略全部 View Context。非页面运行时绝不伪造 HTTP URL。协议中不存在 `subType`、`detail`、`deviceId`、发送尝试、License 字段或顶层 `artifactRefs`。事件 Attribute 最大 8 KiB，请求扩展最大 16 KiB。

`meta.attribution` 是可选的 Session 首触渠道事实，`source` 必填，其余维度可选；每个值最多 120 个 Unicode 字符，完整对象最多 1 KiB，未知字段和控制字符会被拒绝。Browser/H5 只在新 Session 建立时读取 `utm_source`、`utm_medium`、`utm_campaign`、`utm_content`、`utm_term`，重复参数取第一个值，页面跳转不会覆盖。协议不保存完整 Query String，也不提供任意渠道 Metadata 入口。

`runtimePlatform` 始终描述真实宿主。Browser 与 Electron Renderer 使用 `web`；UniApp 上报其编译目标，并增加 `framework: "uniapp"`。Framework 绝不编码为 Platform。语言中立权威位于根 `protocol/`；`@tracera/protocol` 是其不依赖 DOM 的可执行 TypeScript Parser。

只有包含至少一个有效插件 Signal 时，Events 才可以为空。服务端必须避免把插件 Signal 写入遥测详情存储。

页面上下文可以携带 `pageIdentity: { key, name? }`，要求同时提供 `viewId` 与 `pageUrl` 或 `route`。`key` 为最多 240 个字符的稳定页面标识，`name` 为最多 120 个字符的可选显示名称。没有声明时省略该对象，具体访问地址由原字段记录。

## 事件目录

| Type | Name |
| --- | --- |
| `lifecycle` | `app_start`、`app_foreground`、`app_background` |
| `view` | `page_view`、`page_end`、`screen_view`、`screen_end` |
| `interaction` | `click`、`exposure` |
| `network` | `http` |
| `performance` | `navigation`、`resource`、`web_vital`、`custom_metric`、`app_start`、`screen_render` |
| `error` | `handled`、`javascript`、`unhandled_rejection`、`console`、`resource`、`blank_screen`、`native_crash`、`anr`、`app_hang` |
| `custom` | 有界的用户自定义稳定名称 |

事件目录定义统一 Collect V2 能表达的全部客观事实，不代表每个采集端都会产生全部事件。公共能力 Profile 分别声明 Browser、UniApp、微信小程序、微信小游戏、Apple 与 Android 可以产生的事件集合（支持完整 `(runtimePlatform × sdkProfile)` 能力矩阵，包括 `web × uniapp`）；同一事件在所有 Profile 中保持相同语义和线结构，端上只能收窄必填字段或省略没有事实来源的可选字段。服务端可以按应用配置校验 Profile，但不能据此创造第二套线协议。

`view/page_view` 是单个 Document 或 SPA Route View 的即时开始事实。`view/page_end` 是可选终止事实，携带前台可见 `durationMs` 与固定 Reason：`navigation | pagehide | bfcache | session_reset | destroy`。两条事实保留相同的采集时 `viewId`、Page 与 Route。兼容服务端将它们合并为一个页面产品实体；缺少终止事实表示时长未知，不是零。宿主必须只选择一个路由权威：Browser History/Hash 自动采集，或框架适配器调用 `reportPageView`，绝不能同时使用。框架 Route 使用稳定 Pathname 并排除 Query/Hash 基数；Browser 自动采集为 Hash Router 应用保留 Hash Route。

错误携带显式 `severity`。只有 `type=error` 可以创建 Issue。HTTP 使用 `transportState`、`outcome` 与 `outcomeSource`；业务或传输失败不会改变其 Type。

真实 JavaScript `Error` 值保留其有界真实 Stack。非 Error 抛出值使用 `errorName: "NonErrorThrown"`、有界安全序列化，并且不伪造 Stack。错误事件最多包含三个扁平 `causes` Entry；Cycle 会终止 Chain，每项仍受事件大小限制。

Browser、UniApp 与微信小程序/小游戏的 `javascript`、`unhandled_rejection`、`handled` 与携带 `Error` 实例的 `console` 错误均可包含原子 Source Location（脱敏 `sourceUrl`、从 1 开始的 `line` 与非负 `column`）、`bundlePath`、`debugId`（来自构建期注入的 `globalThis.__TRACERA_DEBUG_IDS__` / `globalThis._debugIds`）、结构化 `frames`（每帧可选 `file`、`bundlePath`、`functionName`、`line`、`column`、`debugId`）、可选自定义聚类键 `fingerprint` 以及最近有界操作轨迹 `breadcrumbs`（最多 30 条）。Collector 优先使用显式 `ErrorEvent` Position，否则使用真实 Stack 中第一个有效应用 Frame。运行时未提供可信位置时相关位置字段省略；SDK 绝不伪造 `0/0`。兼容服务端应原样保留这些事实，不通过解析 Stack String 猜测位置。UniApp 与小程序保持同一错误结构，但不伪造 Browser URL。

`interaction/click` 将业务归因与 DOM Location 分离。Collector 沿组合 DOM Path 查找最近的显式 `data-tracera-track-id`；只有 Path 中没有显式 Target 时才使用注册 Target。`trackingId` 与 `trackingName` 描述业务 Target，`targetTag`、可选 `targetId` 与 `targetPath` 描述真实点击元素。`targetPath` 是有界 CSS-like 结构路径，可以包含 Parent Chain；它不是 XPath 或无界原始 DOM Snapshot。不采集 Text Content、Coordinate 或任意 DOM Attribute。

`web_vital` 接受固定 Metric Catalogue：`FCP | LCP | CLS | INP | TTFB`。每次 Revision 携带由 `web-vitals` 提供的稳定 `metricId`；兼容服务端为每个 Metric Identity 保留最新 Revision。Value 是客观 Browser Sample：毫秒指标保持非负毫秒，CLS 保持准确非负 Score。SDK 不分类业务健康；兼容服务端定义 Percentile 与 Good-rate 聚合（Tracera 使用 INP p75 与 `<= 200ms` 良好阈值）。

`performance/navigation` 只在 Document Load 生命周期完成后产生。它携带完成后的 Navigation Timing `durationMs` 与非负 `domParseMs`。TTFB 只有一个权威：`metricName=TTFB` 的 `performance/web_vital`。`loadEventEnd` 为零的不完整 Entry 不是协议事实。

## 响应

Core 不要求普通响应，Custom Server 可以不返回 Body。兼容服务端返回下方标准成功 Envelope 时，Browser Core 会有界读取公共采集策略。只有已安装插件注册了 Control Listener 时，才解析对应命名插件 Control：

```json
{
  "success": true,
  "message": "",
  "code": "SUCCESS",
  "result": {
    "schemaVersion": 2,
    "collectionPolicy": {
      "schemaVersion": 2,
      "revision": 1,
      "expiresAt": 1784611748644,
      "basePerformanceEnabled": true,
      "networkEnabled": true,
      "errorEnabled": true,
      "behaviorCustomEnabled": true,
      "detailSessionSampleRate": 1,
      "ignoredPageUrlPrefixes": [],
      "ignoredHttpUrlPrefixes": [],
      "ignoredErrorPatterns": [],
      "recordScreenSampleRate": 1,
      "recordScreenMaskTextSelector": "[data-tracera-mask]",
      "recordScreenBlockSelector": "[data-tracera-block]"
    },
    "pluginControls": {}
  },
  "timestamp": 1784611448644,
  "requestId": "req-123"
}
```

对于 Browser 与 MiniApp，响应绝不会改变已经完成的 best-effort 尝试。Control 无效时，已订阅插件能力按失败关闭；不解析未安装或未订阅插件的 Control。

当服务端返回 `result.deliveryReceipt`（Schema Version 1，受 64 KiB 响应预算约束）时，回执将本批次事件 ID 划分为四个互斥终态集合：`acceptedEventIds`、`duplicateEventIds`、`skippedUnsupportedEventIds` 与 `rejectedInvalidEventIds`。客户端绝不重试任何终态 ID（包括重复、端能力跳过与非法拒收）；若因 64 KiB 截断存在未出现在四个集合中的事件 ID，仅允许保留未回执 ID 进行有界重排。原生持久 Collect 强制要求匹配 `batchId` 的严格 `deliveryReceipt`，HTTP 成功但无 Receipt、存在未知 ID、Batch 错误、Envelope 格式错误或网络失败都不算接收，并进入有界本地重试。Receipt 只证明持久接收，不证明聚合、告警、符号化或展示。

## 连通性校验探针（`collect-verify`）

`POST {serverUrl}/collect-verify` 是独立于 `/api/collect` 前缀之外的只读校验路由，登记 CORS 白名单与独立限流桶，接受与 `/api/collect` 相同的 Header 与 V2 Body，返回 `{ ok, authOk, licenseState, protocolErrors, capabilityIssues }`。该端点不写库、不消耗日配额、不返回插件控制，也不会污染服务端真实拒收缓存，专用于接入初始化与 CI/发版前验证。

## 页面结束 Beacon

`POST {serverUrl}/collect/beacon` 使用 `text/plain;charset=UTF-8`。严格 JSON Body 包含可选 Tracera Access Key、可选有界 `extensions`、必需 Meta 子集，以及正好一个 `view/page_end`；不包含普通 Queue、Artifact 或插件 Control，也绝不重试。`sendBeacon(true)` 只表示 `queued_to_browser`，不表示持久接收。

Tracera 要求默认 Body Access Key，并在持久化、Outbox、日志或错误详情前移除认证材料。Custom Server 可在 `extensions` 中定义自身有界认证数据。Beacon 不能携带任意请求 Header，Cookie 被省略，普通请求 Header Hook 不适用。

## 制品

录屏使用 Ticket、Upload 与 Complete。Ticket 绑定 Project、Session、Type、Size、SHA-256 与 Expiration。Upload 与 Complete 只使用短期 Ticket。同 Project、同 Session 且已提交的 Artifact 从错误事件引用：

```json
{"attachments":[{"type":"record_screen","artifactId":"artifact-..."}]}
```

Build 级 Debug Artifact / 符号文件采用独立的符号上传接口：
`POST {serverUrl}/symbols/upload-tickets` → `PUT {serverUrl}/symbols/uploads/:ticketId` → `POST {serverUrl}/symbols/uploads/:ticketId/complete`。

- 鉴权仅接受项目级符号密钥 `x-tracera-symbol-key: sym_...`（环境变量 `TRACERA_SYMBOL_KEY`，不可与公开采集 `accessKey` 混用）。
- 支持 `"application/zip"` 流式分片上传，压缩后上限 **200 MiB**（`TRACERA_PROTOCOL_LIMITS.debugArtifactBytes = 209715200`）；单归档最多 2,000 个安全相对路径文件。
- 严格类型包括 `apple_dsym`、`android_mapping`、`android_native_symbols` 与 `browser_sourcemap`（符号接口 `kind: "sourcemap_bundle"`）。制品入库后不可覆盖，重复提交不同摘要返回 `409 SYMBOL_ARTIFACT_IMMUTABLE`。

## 插件 Signal 与 Control

插件 Payload 以插件名为命名空间。Core 只校验 JSON 结构与预算：最多 8 个插件、每个 8 KiB、合计 32 KiB。每个已订阅插件严格解析自己的 Control Payload；订阅 Control 无效时停止该插件能力。可选 Control 响应最大 64 KiB。不存在独立 Control Poll、Remote Config Route 或协议协商 Endpoint。
