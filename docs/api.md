# Client API 与 Hook

## Browser SDK 完整配置参考

`createTracera` 同步校验整个 `TraceraOptions`。未知 Key、无效类型和超出范围的值会抛出 `TraceraConfigError`。下面的示例列出了全部顶层配置和所有内置 Browser 集成配置；生产接入只需要保留实际使用的可选项。

```ts
import { createTracera, type TraceraOptions } from "@tracera/browser";

const options: TraceraOptions = {
  serverUrl: "https://tracera.example.com/api",
  authentication: "tracera",
  accessKey: "application-access-key",
  environment: "production",
  appVersion: "1.0.0",
  user: {
    id: "business-user-id",
    name: "business-user-name",
  },
  optOut: false,
  session: {
    idleTimeoutMs: 30 * 60_000,
    scope: "customer-web-production",
  },
  collection: {
    basePerformanceEnabled: true,
    networkEnabled: true,
    errorEnabled: true,
    behaviorCustomEnabled: true,
    detailSessionSampleRate: 1,
    ignoredPageUrlPrefixes: ["https://example.com/internal/"],
    ignoredHttpUrlPrefixes: ["https://example.com/health/"],
  },
  integrations: {
    pageView: true,
    http: true,
    errors: true,
    performance: {
      navigation: true,
      resource: false,
      webVitals: true,
    },
    click: {
      attribute: "data-tracera-track-id",
    },
    exposure: true,
    blankScreen: {
      threshold: 0.2,
      intervalMs: 3_000,
      maxDurationMs: 30_000,
      points: 9,
    },
  },
  batch: {
    maxEvents: 10,
    flushIntervalMs: 5_000,
  },
  requestExtensions: {
    deployment: "private-cloud",
  },
  hooks: {
    resolvePageIdentity({ route }) {
      return route ? { key: route } : undefined;
    },
    checkRequest(context) {
      return {
        outcome:
          context.status !== null && context.status < 400 ? "success" : "failure",
      };
    },
    beforeEvent(event) {
      return event;
    },
    resolveRequestHeaders({ defaultHeaders }) {
      return { ...defaultHeaders };
    },
    beforeBeacon() {
      return {};
    },
  },
  tags: {
    release: "2026.11.0",
  },
  debug: false,
};

const client = createTracera(options);
```

### 顶层配置

| 字段                    | 类型                    | 默认值                             | 规则                                                                          |
| ----------------------- | ----------------------- | ---------------------------------- | ----------------------------------------------------------------------------- |
| `serverUrl`             | `string`                | 无，必填                           | Tracera API 的 HTTP(S) 根地址（可带或不带 `/api`，SDK 自动规范化为 `.../api`）。 |
| `authentication`        | `"tracera" \| "custom"` | `"tracera"`                        | Tracera 接入保持默认值；只有自定义 Receiver 才使用 `custom`。                 |
| `accessKey`             | `string`                | 无                                 | `tracera` 模式必填，`custom` 模式可选；最多 256 个 Unicode 字符。             |
| `environment`           | `string`                | 未设置                             | 可选环境标签，最多 80 个 Unicode 字符。                                       |
| `appVersion`            | `string`                | 未设置                             | 一等客观应用版本标识（如 `2.4.1`），最多 128 个字符；用于版本对比、回归判定与筛选。 |
| `user.id`               | `string`                | 未设置                             | 初始业务用户 ID，最多 200 个 Unicode 字符。                                   |
| `user.name`             | `string`                | 未设置                             | 初始业务用户名，最多 200 个 Unicode 字符；设置时必须同时提供 `user.id`。      |
| `optOut`                | `boolean`               | `false`                            | 隐私同意前静默启动模式：为 `true` 时不读写 `localStorage`/`sessionStorage`、不发送任何上报，直至显式调用 `client.optIn()`。 |
| `session.idleTimeoutMs` | `number`                | `1_800_000`                        | 整数，范围 60,000～86,400,000 毫秒；Session 绝对生命周期仍固定为 12 小时。    |
| `session.scope`         | `string`                | 由 `serverUrl` 派生                | 稳定应用作用域（同源多应用隔离时显式配置），最多 200 个 Unicode 字符；不得使用轮换 Token。 |
| `collection`            | `CollectionOptions`     | 见下表                             | 本地采集策略；显式字段会锁定该字段，不再被远程策略覆盖。                      |
| `integrations`          | `object`                | 见下表                             | Browser 内置采集器开关与参数。                                                |
| `batch.maxEvents`       | `number`                | `10`                               | 整数，范围 1～100。                                                           |
| `batch.flushIntervalMs` | `number`                | `5_000`                            | 整数，范围 500～60,000 毫秒。                                                 |
| `requestExtensions`     | JSON Object             | 未设置                             | 固定的 Receiver Metadata，最多 16 KiB，并计入完整请求预算。                   |
| `hooks`                 | `object`                | 无 Hook                            | 支持 `resolvePageIdentity`、`checkRequest`、`beforeEvent`、`resolveRequestHeaders`、`beforeBeacon`。 |
| `tags`                  | JSON Object             | `{}`                               | 附加到后续事件，最多 32 KiB；运行后可通过 `setTags` 浅合并。                  |
| `debug`                 | `boolean`               | `false`                            | 开启有界本地调试输出，不改变协议和送达语义。                                  |

### 本地采集策略 `collection`

| 字段                      | 默认值 | 规则                                                                 |
| ------------------------- | ------ | -------------------------------------------------------------------- |
| `basePerformanceEnabled`  | `true` | 是否允许基础性能事实。                                               |
| `networkEnabled`          | `true` | 是否允许网络事实。                                                   |
| `errorEnabled`            | `true` | 是否允许错误事实。                                                   |
| `behaviorCustomEnabled`   | `true` | 是否允许行为和自定义事实。                                           |
| `detailSessionSampleRate` | `1`    | 有限数值，范围 0～1。                                                |
| `ignoredPageUrlPrefixes`  | `[]`   | 最多 64 个页面/路由前缀（Web 为规范 HTTP(S) URL 前缀，非 Web 支持路由或页面名称前缀）；不得包含 Query 或 Hash。 |
| `ignoredHttpUrlPrefixes`  | `[]`   | 最多 64 个规范 HTTP(S) URL Prefix；不得包含认证信息、Query 或 Hash。 |
| `ignoredErrorPatterns`    | `[]`   | 最多 64 条错误消息忽略子串/正则模式（端侧过滤已知噪音，也可由 Admin 远程下发）。 |
| `recordScreenSampleRate`  | `1`    | 录屏会话采样率（0～1）；本地未锁定时可由 Admin 远程采集策略动态控制。 |
| `recordScreenMaskTextSelector` | 未设置 | 录屏额外文本脱敏 CSS 选择器（最多 300 字符），与默认标记及插件本地选项合并生效；可由 Admin 远程下发。 |
| `recordScreenBlockSelector` | 未设置 | 录屏区域屏蔽 CSS 选择器（最多 300 字符），与默认标记及插件本地选项合并生效；可由 Admin 远程下发。 |

本地字段具有最终权威。需要让 Tracera Admin 的远程采集策略控制某个字段时，应从初始化配置中省略该字段，而不是显式填写默认值。

### Browser 集成 `integrations`

| 字段          | 默认值                                                   | 规则                                                                                  |
| ------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `pageView`    | `true`                                                   | 框架路由适配器拥有页面浏览事实时设为 `false`，避免重复上报。                          |
| `http`        | `true`                                                   | 采集完成的 Browser HTTP 事实。                                                        |
| `errors`      | `true`                                                   | 采集未处理 Browser Error 与拒绝事实。                                                 |
| `performance` | `{ navigation: true, resource: false, webVitals: true }` | `false` 完全关闭；`true` 使用默认对象；对象可分别控制三个布尔字段。                   |
| `click`       | `{ attribute: "data-tracera-track-id" }`                 | `false` 完全关闭；`true` 使用默认 Attribute；自定义值必须是长度有界的 `data-*` 名称。 |
| `exposure`    | `true`                                                   | 启用注册式曝光观察。                                                                  |
| `blankScreen` | `false`                                                  | `true` 使用默认值，也可以传入下表对象。                                               |

`blankScreen` 对象的完整范围：

| 字段            | 默认值   | 范围                            |
| --------------- | -------- | ------------------------------- |
| `threshold`     | `0.2`    | 有限数值，严格大于 0 且小于 1。 |
| `intervalMs`    | `3_000`  | 整数，1,000～30,000 毫秒。      |
| `maxDurationMs` | `30_000` | 整数，3,000～120,000 毫秒。     |
| `points`        | `9`      | 整数，4～25。                   |

Hook 的详细输入、输出和失败边界见本页后续 `checkRequest`、`beforeEvent`、请求 Header 与 Beacon 章节。采集、Hook、Transport 与插件故障会被隔离，并通过有界诊断报告。

Queue 最多保存 200 个事件与 2 MiB。单事件最多 64 KiB，普通 Collect Body 最多 240 KiB，包括 Metadata、请求扩展与插件 Signal。Queue 是纯内存 FIFO。溢出时驱逐最旧 Entry；失败批次不重新入队。采集事件时就会冻结 Identity 与 View Context，因此后续 `setUser`、`setTags` 或 `resetSession` 不能重新标记已排队事实。

## 方法

- `track(name, data, { attributes })` 产生 `custom/<name>`；名称应稳定且低基数。
- `reportError(error, options)` 产生跨端统一的 `error/handled`，支持 `severity`（`warning`、`error`、`fatal`）、`attributes` 与自定义聚合指纹 `fingerprint?: readonly string[]`（显式声明业务聚合键，覆盖默认堆栈指纹）。
- `addBreadcrumb(input)` 向有界环形面包屑缓冲（最多 30 条，自动记录导航、点击、HTTP、Console 与自定义节点）追加一条业务上下文，出错时自动随错误事件上报。
- `reportMetric(name, value, options)` 产生 `performance/custom_metric`；Value 必须是有限数值。
- `reportPageView(options)` 关闭前一个 View、记录时长并创建下一个 View。
- `setUser({ id, name? } | null)` 原子更新业务用户 ID 与可选名称。匿名态首次登录保留当前 `sessionId`（便于服务端关联登录前匿名行为并立即 Flush 切点）；切换为不同 `userId` 时自动清空面包屑、轮转 `sessionId` 并通过 `BroadcastChannel` 通知同源标签页防止串号。
- `clearUser()` 显式登出并清空当前用户身份，立即清空面包屑与错误限流状态、强制轮转 `sessionId` 并广播同源标签页同步轮转。
- `optOut()` / `optIn()` / `isOptedOut()` 运行时隐私退出与恢复采集控制：`optOut()` 立即清空待发队列并停止采集与存储写入；`optIn()` 恢复采集与持久化。
- 框架错误辅助导出：`captureReactError(client, error, errorInfo)`（React ErrorBoundary）与 `createVueErrorHandler(client)`（Vue `app.config.errorHandler`），自动保留组件堆栈与上下文。
- `setTags(tags)` 进行浅合并；值为 `null` 时删除 Key。
- `clickRegister`、`clickUnregister` 与 `clickClear` 提供有界注册式点击追踪；显式 `data-tracera-track-id` 仍是零代码路径。`trackingId`/`trackingName` 描述选定业务目标，`targetTag`、可选 `targetId` 与有界 CSS-like `targetPath` 描述真实点击元素；绝不采集原始 Node Text 或无界祖先列表。
- `exposureObserve`、`exposureUnobserve` 与 `exposureClear` 管理有界 IntersectionObserver。
- `flush()` 等待已经接受的有界错误附件任务，再移除并尝试当前可用批次。其 `Promise<void>` 在本地尝试结束后完成，不确认服务端接收。
- `getContext()` 返回当前冻结的 Client/Session/View Identity Snapshot。
- `getStatus()` 返回当前有界运行时计数，不是送达状态。
- `getDiagnostics()` 返回诊断 Code 计数与最新截断 Message 的有界本地摘要，不保存 Payload 或网络响应。
- `on/off` 暴露本地 `status`、`diagnostic`、`capture`、`report`、`view-change` 与 `session-change` 通知。`on` 返回幂等释放函数；通知只用于观察，不能改变 Pipeline 数据。
- `use(plugin)` 安装同步且兼容协议的插件。
- `destroy()` 清理全部自有资源，并执行一次有界最终 Flush。

运行时常量避免在应用代码中重复字符串字面量：

```ts
import {
  TRACERA_CLIENT_EVENT,
  TRACERA_EVENT_LABEL_ZH_CN,
  TRACERA_EVENT_NAME,
  TRACERA_EVENT_TYPE,
  getTraceraEventLabelZhCn,
} from "@tracera/browser";

const dispose = client.on(TRACERA_CLIENT_EVENT.REPORT, ({ request }) => {
  for (const event of request.events) {
    console.log(getTraceraEventLabelZhCn(event), event);
  }
});

// 后续只移除这个 Observer。
dispose();
```

`capture` 描述本地采集边界（`accepted | dropped | rejected`）。SDK 构建并校验最终请求后、普通 Collect Transport 尝试前，`report` 会且只会触发一次。两者都不表示送达或服务端接收。页面退出 Beacon 有意不映射该通知，因为页面可能已经离开。多个 Observer 可以共存，Listener 故障与宿主和 Pipeline 相互隔离。

`TRACERA_EVENT_LABEL_ZH_CN` 是以 `type:name` 为 Key 的公共内置 zh-CN 字典。推荐使用 `getTraceraEventLabelZhCn(event)` 查询；对用户自定义名称，它会回退到“自定义事件”等稳定事件家族标签。SDK Payload 保持语言中立，由用户界面决定是否使用该展示 Helper。

## HTTP 结果与 `checkRequest`

默认分类有意只表达事实：完成的 HTTP 200–399 为 `success`；4xx、5xx、网络错误、超时、中止或缺少 Status 均为 `failure`。失败仍是 `network/http`，绝不会变成前端错误或 Issue。

```ts
const client = createTracera({
  serverUrl: "https://tracera.example/api",
  accessKey: "public-key",
  hooks: {
    async checkRequest(context) {
      if (context.status !== 200) return { outcome: "failure" };
      const body = await context.readBody();
      const parsed = body ? JSON.parse(body) : null;
      return parsed?.success === true
        ? { outcome: "success" }
        : { outcome: "failure", message: "business response rejected" };
    },
  },
});
```

Hook 限时 1 秒、最大并发 20 个，并且最多从 JSON、Problem JSON 或 Text Response 读取 64 KiB。`getResponseHeader(name)` 只暴露运行时真实可读的 Header。SDK 默认映射 `x-request-id`，并从有效 `traceparent` 提取 W3C Trace ID；Custom Server 可以返回 `requestId`/`traceId` 覆盖它们，或返回 `null` 删除。SDK 绝不向宿主请求注入 Trace Header。Browser 与 UniApp 共享同一个结果规范化器：Message 截断为 300 字符；Correlation ID 超过 300 字符会被拒绝；Control Character 无效。失败、超时或无效结果会回退到默认分类器，产生有界诊断但不丢弃 HTTP 事实。Response Body 绝不会自动上报。

```ts
hooks: {
  checkRequest(context) {
    return {
      outcome: context.status === 200 ? "success" : "failure",
      requestId: context.getResponseHeader("x-correlation-id"),
      traceId: context.getResponseHeader("x-trace-id"),
    };
  },
}
```

## `beforeEvent`

`beforeEvent` 是同步 Hook。它接收已经清理的不可变 Snapshot，并返回新事件或 `null`。返回事件会再次解析与脱敏。Hook 不能改变 Pipeline 拥有的 Identity、Event Type/Name、Page/View Fact 或 Attachment。

```ts
hooks: {
  beforeEvent(event) {
    if (event.type === "custom" && event.name === "private_action") return null;
    return { ...event, data: { ...event.data, email: "[redacted]" } };
  }
}
```

转换抛错或无效时，只对该事件按失败关闭处理。

## 请求扩展

`requestExtensions` 是 Client 初始化时固定的可选 JSON 对象。它会复制到每个普通 Collect Envelope，计入 16 KiB 扩展限制与完整 240 KiB 请求限制，不能改变 Event、Metadata、Delivery、URL 或 Header Identity。只用于由 Receiver 拥有的稳定部署 Metadata。

```ts
const client = createTracera({
  serverUrl: "https://collector.example/api",
  authentication: "custom",
  requestExtensions: { deployment: "private-cloud" },
});
```

事件级 `attributes` 与请求级 `requestExtensions` 是仅有的通用数据扩展点。动态事实属于事件 Attribute 或 Tag；请求扩展有意不设计为每批回调。内置事件 `data` 始终是严格判别联合契约，使生成的 `.d.ts` 对 Tracera 与 Custom Node.js Server 都有价值。

## 认证与最终请求 Header

Tracera 路径有意保持简短：提供 `serverUrl` 与 `accessKey` 即可，不需要认证模式或 Hook。只有 Receiver 不是 Tracera 时才设置 `authentication: "custom"`；在该显式模式下，`accessKey` 可选。

`resolveRequestHeaders` 是面向 Collect 与 Artifact Ticket/Upload/Complete 请求、仅用于数据面的同步 Finalization Hook。它接收冻结的 Tracera 默认值，并且必须返回完整最终 Header Record。SDK 校验名称、值、数量与总字节，Hook 后绝不再次合并默认值。抛错、返回 Promise 或无效 Header 只会取消本次尝试、记录诊断，绝不会回退到已删除凭据。

```ts
const client = createTracera({
  serverUrl: "https://collector.example/api",
  authentication: "custom",
  hooks: {
    resolveRequestHeaders({ defaultHeaders }) {
      return {
        ...defaultHeaders,
        authorization: `Bearer ${readCurrentToken()}`,
        "x-company-app-id": "app-1",
      };
    },
  },
});
```

如需保留 Tracera 默认值但替换其 Header，应显式 Clone 后删除：

```ts
resolveRequestHeaders({ defaultHeaders }) {
  const headers = { ...defaultHeaders };
  delete headers["x-tracera-access-key"];
  headers.authorization = `Bearer ${readCurrentToken()}`;
  return headers;
}
```

该 Hook 看不到也不能改变宿主 `fetch`、XHR 或 `uni.request` Header，也不适用于 PageSpy WebSocket 或 Beacon。

## 页面退出 Beacon Hook

`sendBeacon` 无法添加任意 Header，因此 Browser 暴露独立同步 `beforeBeacon` Hook。它只能返回可选 `accessKey`、有界 `extensions`，或用 `null` 跳过尝试；不能改变事件事实。抛错或返回无效值会取消 Beacon 并记录诊断，不存在兜底、响应读取或重试。

```ts
hooks: {
  beforeBeacon() {
    return { extensions: { authentication: { token: readCurrentToken() } } };
  },
}
```

## Session 作用域与多标签页隔离

所有应用 SDK 默认按 `serverUrl` 确定 Session Scope，绝不使用轮换认证 Token；同源部署多个应用时通过稳定的 `session.scope` 显式隔离。Browser 使用 `sessionStorage` 并为每个标签页绑定独立内存 `tabInstanceId`，结合 `BroadcastChannel` 自动检测克隆标签页冲突与同源登出/切号，避免多标签页共用 `sessionId` 串号；UniApp/微信小程序与小游戏使用平台同步存储，Apple/Android 使用应用私有存储。默认空闲超时为 30 分钟，可配置范围为 1 分钟至 24 小时，绝对生命周期固定为 12 小时。SDK 在下一次采集或应用重新进入前台时自动判断并轮换，与 SPA 导航一同原子提交 `(url, route, pageIdentity)` 快照，业务代码一般无需手动调用 `resetSession()`；用户登出请使用 `clearUser()`。

## 错误规范化

`reportError` 保留真实 `Error` Name/Message/Stack，以及最多三项、扁平且 Cycle-safe 的 Cause Chain。非 Error 值经过有界安全序列化，标记为 `NonErrorThrown`，不会伪造 SDK Stack。真实 Stack 暴露有效应用 Frame 时，JS 错误（`error/javascript`、`error/unhandled_rejection`、`error/handled`）还会提取并附带原子 Source Location（脱敏 `sourceUrl`、从 1 开始的 `line` 与非负 `column`）、`bundlePath`、`frames` 以及来自构建插件注入映射表（`globalThis.__TRACERA_DEBUG_IDS__` / `globalThis._debugIds`）的 `debugId`；不可用位置直接省略，不写成零。UniApp 与微信小程序/小游戏使用同一错误协议，但不伪造 Browser URL。

```ts
client.reportError({ code: "PAYMENT_REJECTED", retryable: false });
client.reportError(
  new Error("checkout failed", {
    cause: new Error("payment provider unavailable"),
  }),
);
```

## 本地诊断

`on("diagnostic", listener)` 观察注册后的诊断。`getDiagnostics()` 还以有界 Snapshot 暴露初始化阶段失败：最多 64 个不同 Code、饱和计数、每项只保存最新 300 字符 Message。`getStatus()` 描述当前 Client/Queue 状态。以上 API 都不记录服务端接收、Response Body、重试状态或日志历史。

```ts
const stop = client.on("diagnostic", console.warn);
console.table(client.getDiagnostics().entries);
stop();
```

## 发送边界

普通 Collect 执行带有界超时的 `fetch` 或 `uni.request` 尝试。支持原生 `CompressionStream("gzip")` 的 Browser / 原生端在常驻非卸载路径且载荷达到体积阈值（>= 2 KiB）时自动启用 `Content-Encoding: gzip` 压缩上报；卸载路径（`keepalive` / `sendBeacon`）及微信小程序 / UniApp 保持明文 JSON，避免阻塞页面卸载。服务端返回 `429` 或 `503` 时的处理因端而异，见[发送与重试](./operations.md#发送与重试)。Browser `fetch` 观测做到零副作用：仅在配置了 `checkRequest`、非流式响应且内容长度 <= 64 KiB 时安全克隆读取并在结束时取消未消费流，不替换或修改宿主原始 `Response` 对象、不吞掉 `AbortError` 或拒绝异常、不制造多余的 `unhandledrejection`。页面隐藏（`visibilitychange` -> `hidden`）触发的 `keepalive` Flush 与 `pagehide` Beacon 均严格限制在 `<= 48 KiB` 预算内（Beacon 上限 32 KiB），防止浏览器 64 KiB keepalive 上限丢弃批次。

Browser Core 最多读取 64 KiB 控制响应，只接收严格、未过期且 Revision 不倒退的 `result.collectionPolicy`、已订阅插件的 `result.pluginControls`，以及可选的四态 `result.deliveryReceipt`（`acceptedEventIds`、`duplicateEventIds`、`skippedUnsupportedEventIds`、`rejectedInvalidEventIds`：终态 ID 绝不重试，仅在 64 KiB 回执截断时对未回执 ID 进行有界重排）。已订阅 Control 无效时会停止该插件能力，而不是保留旧状态。格式错误的响应绝不会改变已经完成的发送尝试，也不会逃逸到宿主应用。不存在独立策略 Route、轮询 Loop 或后台刷新 Timer。

## 连通性探针与只读请求封装

- **只读校验探针 `POST {serverUrl}/collect-verify`**：使用与 Collect 相同的 `x-tracera-access-key` 和 V2 Payload 验证接入配置，返回 `{ ok, authOk, licenseState, protocolErrors, capabilityIssues }`，零写库、零配额、零拒收缓存污染。
- **小程序 / UniApp 只读宿主 `wrapRequest`**：在 `@tracera/wechat-miniapp` 与 `@tracera/uniapp` 中，当宿主冻结 `wx.request` 或 `uni.request` 时，`client.getStatus().requestInstrumentation` 为 `"readonly_host"` 并上报 `"READONLY_HOST"` 诊断；业务方可使用 `client.wrapRequest(fn)` 或顶层 `wrapRequest(client, fn)` 显式包装业务请求函数。
- **统一开发与 CI CLI（`tools/tracera-cli.mjs`）**：收口 Web/小程序 Source Map 上传（`symbols upload`）、CI 发版对比门禁（`release-check`，基于 `TRACERA_PAT` 调用只读 CI 对比接口）、接入探针（`verify`）与 MCP 配置初始化（`mcp init`，支持生成 Claude/Cursor/Codex 配置并安装 Skills）。原生 iOS dSYM / Android ELF / ProGuard 大符号归档（最高 200 MiB 流式上传）继续使用专用 Go 二进制 `tracera-artifacts`，完整分工对比见[原生可靠性与调试制品](./native.md)。
- **Source Map 注入与符号上传（`tools/tracera-sourcemaps.mjs`）**：提供零依赖的 Vite / Rollup / Webpack / esbuild 插件，在 chunk 哈希与 SRI 计算前成对注入 `debugId` 并输出 `tracera-debug-id-manifest.json`，再由 CLI 凭 `TRACERA_SYMBOL_KEY`（`sym_...`）上传并在收到不可变回执后剥离公开 `.map`。

## 页面标识与名称

Browser、UniApp 和基于小程序页面生命周期的 SDK 支持这个回调，也支持在 `reportPageView` 时就地传入页面名称；原生 Apple 与 Android 宿主可通过 `screenView(route, name: ...)`（iOS）或 `screenView(route, name)`（Android）同时提供稳定屏幕标识与可选显示名称（写入 `pageIdentity`）。在 `hooks.resolvePageIdentity({ route, pageUrl })` 中从业务路由表返回 `{ key, name? }` 或 `undefined`。SDK 在页面开始时调用并冻结结果。同一页面的浏览、结束及关联错误或请求共用这次声明。匹配失败或回调异常时仍上报原有页面事实。

例如，业务负责人确认订单详情按动态段合并，帮助文档目录中的文章按栏目合并。已有路由元数据时直接读取业务路由的匹配结果。以下是使用普通浏览器路径的等价配置，具体名称由接入项目确认。

```ts
const hooks = {
  resolvePageIdentity({ route, pageUrl }: { route?: string; pageUrl?: string }) {
    const path = route ?? (pageUrl ? new URL(pageUrl).pathname : "");
    if (/^\/orders\/[^/]+$/u.test(path)) return { key: "order-detail", name: "订单详情" };
    if (path.startsWith("/help/articles/")) return { key: "help-articles", name: "帮助文章" };
    return undefined;
  },
};
```

把回调加入当前 SDK 的 `hooks`。不同功能共用一个目录时按各自的已匹配路由分别命名。Hash 路由使用业务路由器提供的实际路由。
