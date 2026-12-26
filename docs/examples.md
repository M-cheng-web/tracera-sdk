# 本地示例

这些示例用于把当前仓库源码直接接入本地 Tracera，不依赖已发布 npm 包。每个示例都是独立可运行工程，拥有独立入口与端口，不经过统一示例中心、iframe 或共享路由。Next.js、Angular、Svelte、Electron Renderer、UniApp 与微信小程序示例实际运行对应框架；共享代码只提供同一套 SDK 验证场景，不替代宿主生命周期。

## 启动

在 Tracera 仓库启动完整开发环境：

```bash
pnpm dev:all
```

在 `tracera-sdk` 仓库同时启动全部独立示例：

```bash
pnpm dev
```

也可以只启动一个示例，例如：

```bash
pnpm --filter @tracera/example-vanilla dev
```

随后打开 Tracera Admin 与需要验证的示例地址。

- Tracera Admin：`http://localhost:7020`
- Vanilla：`http://127.0.0.1:7300`
- Next.js：`http://127.0.0.1:7305`
- Angular：`http://127.0.0.1:7306`
- Svelte：`http://127.0.0.1:7307`
- Electron Renderer：`http://127.0.0.1:7308`
- UniApp H5：`http://127.0.0.1:7309`
- Custom Plugin：`http://127.0.0.1:7310`
- Custom Server：`http://127.0.0.1:7311`
- 微信小程序（构建型示例，无 HTTP 端口）：`examples/wechat-miniapp`

这段端口专门保留给独立 SDK 示例，避开 Tracera 本地服务端与控制台开发端口。

示例默认上报到 `http://127.0.0.1:7010/api`。每个页面都允许临时修改 `serverUrl` 和接入密钥，并将该示例的修改保存在浏览器 `localStorage`；“恢复本地默认值”会回到下表配置。

示例不覆盖批处理参数，因此会直接验证 SDK 正式默认规则：队列达到 10 条事件或 5 秒间隔到期时触发一次普通 Collect；手动 `flush` 只提前触发发送，不提供送达状态；限流时的重试规则见[发送与重试](./operations.md#发送与重试)。

## Admin 应用映射

在 Admin 创建应用时选择表中项目类型与 `development` 环境，开启“自定义密钥”，填入固定开发接入密钥。Admin 生成的应用 ID 是服务端权威标识；示例展示的是可由创建流程指定的公开接入密钥，不伪造应用 ID。

| 示例 | 项目类型 | 固定开发接入密钥 |
| --- | --- | --- |
| Vanilla Browser | `web` | `pk_SdkExampleVanilla` |
| Next.js | `web` | `pk_SdkExampleNext` |
| Angular | `web` | `pk_SdkExampleAngular` |
| Svelte | `web` | `pk_SdkExampleSvelte` |
| Electron Renderer | `web` | `pk_SdkExampleElectron` |
| UniApp H5 | `web`（`framework: "uniapp"`） | `pk_SdkExampleUniApp` |
| Custom Plugin | `web` | `pk_SdkExamplePlugin` |
| 微信小程序（`examples/wechat-miniapp`） | `wechat_miniapp` | 在示例配置中填入对应小程序应用密钥 |

`Custom Server` 是协议解析示例，不产生前端 Telemetry，也不需要创建应用。

## 自建服务端接入配方

Tracera 官方接入只需要 `serverUrl + accessKey`，下面的配置仅面向自建服务端，不会增加 Tracera 用户的接入步骤。

完全移除 Tracera Access Key：

```ts
const client = createTracera({
  serverUrl: "https://collector.example/api",
  authentication: "custom",
});
```

替换为动态 Bearer Token，并增加公司应用标识：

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

这些配方只改变 SDK 自己的数据面请求，不会修改宿主应用的 `fetch`、XHR 或 `uni.request`。普通 Collect 不持久化，重试规则见[发送与重试](./operations.md#发送与重试)。

## 验证顺序

1. 打开对应的独立示例地址，确认页面显示的地址和密钥。页面加载后会立即挂载 SDK；重复挂载被阻止，也可先卸载、修改配置后再挂载。
2. 在 Admin 创建与当前示例匹配的应用。创建前已经发生的上报可以失败，示例不会判断、缓存或重试；创建后继续触发新事件即可。先创建应用再打开示例也同样有效。
3. 使用自定义事件、性能指标、路由、HTTP、错误、用户标签和 Session 按钮产生事实。页面顶部 message 只反馈本地操作是否执行；右侧上报卡片继续展示最终 Collect 结构。所有 Browser 示例采用完整集成模式，初始化后会显式 `use()` PageSpy 与录屏，并展示 `loading / enabled / failed / disabled` 本地插件状态；按钮用于停用和重新启用。UniApp 只展示主动错误、页面、Session 与 `uni.request` 等真实能力，不伪装 Browser DOM、资源、曝光、PageSpy 或录屏能力。
4. 页面左侧是业务测试区，右侧 30% 是实时上报区；两侧在视口内各自滚动，不产生页面级双滚动条。右侧只订阅公开的 `REPORT` 通知，每次普通 Collect 发送尝试生成一张独立卡片，展示公共数据与默认折叠的事件明细。事件中文名来自 SDK 公开映射，不在示例内重复维护。最多保留最近 20 张卡片。
5. 点击 `flush` 只提前触发一次客户端发送尝试。示例的正确 Script、Stylesheet 与网络图片都来自本地确定性端点；错误资源固定返回 404，不依赖公共 CDN 或第三方媒体服务。
6. 回到 Admin 检查事件、请求、错误、性能、Session、PageSpy 和录屏菜单中的服务端权威结果。

卸载 SDK 会同时取消示例尚未执行的错误压力与白屏定时任务，并恢复示例根节点，避免测试动作在 SDK 生命周期结束后继续影响宿主页面。

PageSpy 与录屏通过动态 `import()` 加载。普通业务项目只有执行 `client.use()` 才会加载对应能力；本仓库 Browser 示例为了覆盖完整联调路径会在挂载后主动执行这一步。录屏在 `use()` 后加载 rrweb，PageSpy 只有取得用户同意后的有效一次性 ticket 才加载上游运行时。停用插件或卸载 SDK 会释放插件资源。

## 构建验证

```bash
pnpm test:examples
```

该命令先统一检查所有示例的 TypeScript 契约，再逐个构建每个独立示例，防止某个页面只在开发模式下偶然可用。其中 `examples/wechat-miniapp` 是干净无样式的微信小程序标准 API 覆盖模板，包含 `Page()` 首页与 `Component()` 构造页面（`pages/detail/index`）。

在 macOS + Xcode 环境下，还可以单独运行可选的 iOS Simulator 验证（覆盖真实 `#if canImport(UIKit)` 与 `#if canImport(SwiftUI)` 分支；设置 `TRACERA_LIVE_SERVER_URL` 与 `TRACERA_LIVE_ACCESS_KEY` 时可同步向本地 Tracera 发起真实 V2 持久上报）：

```bash
pnpm apple:sim:test
```
