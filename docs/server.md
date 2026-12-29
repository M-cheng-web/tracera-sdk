# 实现兼容服务端

需要完整受支持系统时，使用自部署 Tracera。`@tracera/protocol` 是完整受支持的 Node.js 服务端契约，也是 Tracera 消费的包。Custom Server 可以实现公共数据面契约以接收本 SDK，但其框架、持久化、运维与非 Node 语言绑定由实现者负责。

## Collect 边界

```ts
import { parseCollectRequestTolerant } from "@tracera/protocol";
// 两个函数的完整实现见 examples/custom-server/src/index.ts
import { createDeliveryReceipt, readCollectBody } from "./collect-helpers";

async function collect(request: Request): Promise<Response> {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return new Response(null, { status: 415 });
  }
  const principal = await authenticateWithYourOwnPolicy(request.headers);
  if (!principal) return new Response(null, { status: 401 });
  // 有上限地解压 gzip；超限返回 413，未知编码返回 415
  const report = parseCollectRequestTolerant(await readCollectBody(request));
  // 持久化 report.events，返回其中已经接收过的 Event ID
  const duplicateEventIds = await durableAccept(principal, report);
  const deliveryReceipt = createDeliveryReceipt(report, duplicateEventIds);
  return Response.json({
    success: true,
    message: "",
    code: "SUCCESS",
    result: {
      schemaVersion: 2,
      collectionPolicy: {
        schemaVersion: 2,
        revision: 1,
        expiresAt: Date.now() + 60_000,
        basePerformanceEnabled: true,
        networkEnabled: true,
        errorEnabled: true,
        behaviorCustomEnabled: true,
        detailSessionSampleRate: 1,
        ignoredPageUrlPrefixes: [],
        ignoredHttpUrlPrefixes: [],
      },
      pluginControls: {},
      ...(deliveryReceipt ? { deliveryReceipt } : {}),
    },
    timestamp: Date.now(),
    requestId: crypto.randomUUID(),
  }, { status: 202 });
}
```

Browser、iOS 与 Android 会对较大的批次使用 `Content-Encoding: gzip`，服务端必须支持。压缩前与解压后的 Body 都以 240 KiB（`TRACERA_PROTOCOL_LIMITS.collectBytes`）为上限，并且必须边解压边计数；先完整解压再检查大小，会让很小的请求占满内存。

使用 `parseCollectRequestTolerant` 接收批次：Envelope 错误时拒绝整个请求，单个未知或无效的事件分别进入 `skippedUnsupportedEvents` 与 `rejectedInvalidEvents`，其余事件照常接收。用严格的 `parseCollectRequest` 接收，会因一个事件丢掉整批。

1.0 的枚举与字段是封闭集合。新增枚举值或字段时，先升级服务端，再发布使用它们的 SDK。

在分配无界状态前执行导出的 Body/Event/Plugin 限制。校验时间戳窗口与唯一 Event ID。使用自身认证策略解析 Project Identity，并按 Project 与 Network Origin 限流。`x-tracera-access-key` 只是 Tracera 默认值；兼容 Custom Server 可以配置 SDK 最终 Header Hook，改用 Bearer 或其他有界 Header。Custom Server 可以省略成功响应 Body；Browser Core 会继续使用最后一个有效且未过期的策略，或本地/默认配置。存在 Body 时，必须使用包含 `result.collectionPolicy` 与 `result.pluginControls` 的严格成功 Envelope。SDK 不把拒绝解释为送达状态；真实 Status 与 Envelope 对运维人员、Proxy 与人工诊断仍有价值。

如果没有插件使用 Control，`202` 空 Body 足以满足 SDK 互操作。实现 PageSpy Control 时，返回上述严格 Envelope。任何 Ingest ID 都应由服务端生成，并把服务端 Outbox Retry、Idempotency 与 Reconciliation 留在公共请求之外。

原生持久请求是空响应规则的显式例外。存在 `delivery` 时，返回 Schema Version 1 的 `deliveryReceipt` 前，必须持久化或幂等识别每个已接收 `eventId`。其 `batchId` 必须匹配，ID 必须是请求的唯一子集，并且只出现在一个状态中：

- `acceptedEventIds`：本次已持久化。
- `duplicateEventIds`：以前已经接收过。
- `skippedUnsupportedEventIds`：服务端不支持的事件类型。
- `rejectedInvalidEventIds`：校验失败的事件。

客户端会删除出现在任一状态中的事件，并重试未出现的事件，因此不要列出尚未持久化的 ID。没有严格 Receipt 的 HTTP 2xx 是失败原生尝试。Receipt 只表示持久接收，不表示聚合、告警、符号化或展示完成。

## Beacon 边界

只通过 `parseBeaconRequest` 解析 `text/plain;charset=UTF-8`，并且只接收一个不带附件的 `view/page_end`。Tracera 认证可选 Body `accessKey`；Custom Server 可以改为解析 `beforeBeacon` 生成的有界 `extensions`。日志、队列或持久化前移除全部认证材料，并复用正常 Project/Rate/Durable-acceptance 规则。接收后返回 204。`sendBeacon(true)` 只表示浏览器已将请求排队，关闭时仍可能丢失。

## 制品

实现三个显式步骤：签发绑定 Project/Session 或 Application-Build Identity/Type/Size/Hash 的短期 Ticket；只使用该 Ticket 接收对象；仅在验证存储 Size 与 SHA-256 后 Complete。`parseArtifact*` 函数校验 JSON 边界。Collect Attachment 校验必须证明已提交状态，并且 Project/Session 匹配。

Build 级符号通过独立的 `POST /api/symbols/upload-tickets` → `PUT /api/symbols/uploads/:ticketId` → `POST /api/symbols/uploads/:ticketId/complete` 接口上传，仅鉴权项目级 `x-tracera-symbol-key: sym_...`，支持 `application/zip` 与 200 MiB 压缩上限，入库后不可覆盖（异摘要返回 `409 SYMBOL_ARTIFACT_IMMUTABLE`）。类型统一为 `dsym`、`proguard`、`elf` 与 `sourcemap_bundle`。符号化前 Application ID、Application Version、Build Number 或 JS `debugId`/`bundlePath` 必须严格匹配。将 `raw`、`symbolicating`、`missing_artifact`、`identity_mismatch`、`failed` 与 `symbolicated` 保持为不同状态。绝不选择相近版本或猜测可读 Frame；符号化投影必须保留 Raw Address 与实际使用的准确 Artifact Identity。

## 多平台投影

保持 `runtimePlatform`（`web | ios | android | wechat_miniapp | wechat_minigame`）与 `framework` 分离。Page 与 Screen 事实投影到同一个 View 模型，同时保留原始 Event Identity、Platform 与 Framework。缺失平台事实保持缺失，绝不写成零或伪造 Browser 字段。

Lifecycle、HTTP、Performance、Session、User、Tag 与自定义事实可以复用一个应用域。Browser/JS Error、MiniApp Error、原生 Crash、Android ANR 与 Apple Hang 进入同一个错误发现流程。原生 Thread、Raw Address、技术 Build Identity 与 Symbolization State 是详情证据，不是独立的每平台 Admin。兼容 Consumer 应复用现有概览、Session/View、HTTP、Performance 与 Error 页面，只增加必要的 Platform/Framework Filter 与原生错误详情。

声称支持前，针对真实服务执行共享 Fixture、原生 Receipt 幂等、每一种 Artifact State 与已知 Frame 符号化。本仓库 Mock Receiver 只证明公共契约，不证明 Tracera 部署已经实现 Consumer 投影。

## 录屏与 PageSpy

单靠 JSON Parser 无法实现 PageSpy。兼容服务需要权威 Room、一次性 Ticket、Origin/Freshness 校验、WebSocket Relay、Fencing 与固定静态 Client Route。基础 Custom Server 不应返回 `page-spy` Control。

录屏需要对象存储与上述 Artifact 生命周期。服务端不必理解 rrweb Event 才能保存内容，但 Replay UI 必须把存储内容视为不可信数据。

## 自建服务端接入配方

Tracera 官方接入只需要 `serverUrl + accessKey`，下面的配置仅面向自建服务端，不会增加 Tracera 用户的接入步骤。

完全移除 Tracera Access Key：

```ts
import { createTracera } from "@tracera/browser";

const client = createTracera({
  serverUrl: "https://collector.example/api",
  authentication: "custom",
});
```

替换为动态 Bearer Token，并增加公司应用标识：

```ts
import { createTracera } from "@tracera/browser";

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

映射业务响应中已经暴露给浏览器的关联 Header：

```ts
hooks: {
  checkRequest(context) {
    return {
      outcome: context.status !== null && context.status >= 200 && context.status < 400
        ? "success"
        : "failure",
      requestId: context.getResponseHeader("x-correlation-id"),
      traceId: context.getResponseHeader("x-trace-id"),
    };
  },
}
```

事件级附加事实使用 `attributes`，整次 Collect 的固定部署信息使用初始化时的 `requestExtensions`：

```ts
client.track("checkout", { step: "paid" }, {
  attributes: { tenant: "north" },
});

const client = createTracera({
  serverUrl: "https://collector.example/api",
  authentication: "custom",
  requestExtensions: { deployment: "private-cloud" },
});
```

Beacon 无法携带自定义 Header；自建服务端若接收页面退出事件，只能使用独立、受限的 Body 扩展：

```ts
hooks: {
  beforeBeacon() {
    return {
      extensions: { authentication: { token: readCurrentToken() } },
    };
  },
}
```

非 `Error` 值会以 `NonErrorThrown` 上报且不会生成虚假堆栈；真实 `Error.cause` 最多保留三层真实错误链：

```ts
client.reportError({ code: "PAYMENT_REJECTED", retryable: false });
client.reportError(
  new Error("checkout failed", {
    cause: new Error("payment provider unavailable"),
  }),
);
```

初始化阶段和运行阶段的本地诊断均可通过有界快照查看：

```ts
const stop = client.on("diagnostic", console.warn);
console.table(client.getDiagnostics().entries);
stop();
```

这些配方只改变 SDK 自己的数据面请求，不会修改宿主应用的 `fetch`、XHR 或 `wx.request`。普通 Collect 不持久化，重试规则见[发送与重试](./operations.md#发送与重试)。

## 本仓库不提供的内容

上述代码片段不实现 Tracera Admin、PostgreSQL Outbox、ClickHouse 查询、RustFS 对象存储治理、Valkey PageSpy 权威、License、AI、备份/恢复或生产部署。本仓库不发布 Java、Go、C# 或其他服务端 SDK、生成绑定、数据库模型或可部署 Custom Server Template。Mock Endpoint 可用于协议验证，但不能描述为生产持久接收。License 完全属于服务端：无论服务端接收、拒绝或不返回 Body，SDK 的提交方式都相同。
