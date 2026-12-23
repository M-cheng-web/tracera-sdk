# 框架与运行时

先在 Tracera Admin 创建应用并取得 `serverUrl + accessKey`。Tracera 1.0 中，全部 Web 框架（Vue 2/3、React、Nuxt、Next、Angular、Svelte 与 Electron Renderer）均直接安装 `@tracera/browser`，不再需要独立的框架包装包。同一 JavaScript Realm 只能存在一个活动 Client。

> Tracera SDK 不发布到 npm Registry；下文中的 `.tgz` 离线包均来自同版本 `tracera-release` 对应的目标交付 ZIP（或在源码仓库本地执行 `pnpm delivery:candidate` 生成）。

## Vue 2

```bash
pnpm add ./tracera-sdk-browser-1.0.0.tgz
```

```ts
import Vue from "vue";
import { createTracera } from "@tracera/browser";

const client = createTracera({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "application-access-key",
  integrations: { pageView: false },
});

const previousErrorHandler = Vue.config.errorHandler;
Vue.config.errorHandler = (err, vm, info) => {
  client.reportError(err, {
    severity: "error",
    attributes: { framework: "vue2", lifecycle: info },
  });
  previousErrorHandler?.(err, vm, info);
};

router.afterEach((to) => {
  client.reportPageView({ route: to.path });
});

// 销毁宿主时按顺序执行：
Vue.config.errorHandler = previousErrorHandler;
await client.destroy();
```

链式保留已有 `errorHandler` 时不得替换其参数或调用顺序。路由回调拥有页面浏览权威时，必须关闭 Browser 自动 `pageView`，避免一次导航产生两个事实。

## Vue 3

```bash
pnpm add ./tracera-sdk-browser-1.0.0.tgz
```

```ts
import { createTracera } from "@tracera/browser";

const client = createTracera({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "application-access-key",
  integrations: { pageView: false },
});

const previousErrorHandler = app.config.errorHandler;
app.config.errorHandler = (err, instance, info) => {
  client.reportError(err, {
    severity: "error",
    attributes: { framework: "vue3", lifecycle: info },
  });
  previousErrorHandler?.(err, instance, info);
};

router.afterEach((to) => {
  client.reportPageView({ route: to.path });
});
```

宿主卸载时先恢复 `app.config.errorHandler`，再等待 `client.destroy()`。

## React

```bash
pnpm add ./tracera-sdk-browser-1.0.0.tgz
```

```tsx
import { Component, type ReactNode } from "react";
import { createTracera, type TraceraClient } from "@tracera/browser";

export const tracera = createTracera({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "application-access-key",
  integrations: { pageView: false },
});

export class AppErrorBoundary extends Component<
  { client: TraceraClient; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: Error, info: { componentStack?: string }) {
    this.props.client.reportError(error, {
      severity: "error",
      attributes: info.componentStack
        ? { framework: "react", componentStack: info.componentStack.slice(0, 1000) }
        : { framework: "react" },
    });
  }
  render() {
    return this.state.hasError ? null : this.props.children;
  }
}
```

在应用入口创建单一全局 `tracera` 实例，并在路由器完成导航回调中调用 `tracera.reportPageView({ route: pathname })`，不要在每次 Render 中重建 Client 或重复上报路由。

## Nuxt

```bash
pnpm add ./tracera-sdk-browser-1.0.0.tgz
```

创建仅在 Client 执行的插件，例如 `plugins/tracera.client.ts`：

```ts
import { createTracera } from "@tracera/browser";

export default defineNuxtPlugin((nuxtApp) => {
  const client = createTracera({
    serverUrl: "https://tracera.example.com/api",
    accessKey: "application-access-key",
    integrations: { pageView: false },
  });

  const previousErrorHandler = nuxtApp.vueApp.config.errorHandler;
  nuxtApp.vueApp.config.errorHandler = (err, instance, info) => {
    client.reportError(err, {
      severity: "error",
      attributes: { framework: "nuxt", lifecycle: info },
    });
    previousErrorHandler?.(err, instance, info);
  };

  useRouter().afterEach((to) => {
    client.reportPageView({ route: to.path });
  });

  return { provide: { tracera: client } };
});
```

`.client.ts` 插件仅在浏览器执行，不会在 SSR 中初始化；通过关闭 `integrations.pageView` 交由路由器作为唯一页面权威。

## UniApp

UniApp 是独立主运行时，不与 `@tracera/browser` 同时安装。它当前属于源码级预览，必须在最终 H5、微信小程序或 App 目标中人工验证。

```bash
pnpm add ./tracera-sdk-uniapp-1.0.0.tgz
```

```ts
import { createTraceraUniApp, wrapRequest } from "@tracera/uniapp";

export const tracera = createTraceraUniApp({
  uni,
  serverUrl: "https://tracera.example.com/api",
  accessKey: "application-access-key",
});

// 只有宿主的 uni.request 无法自动包装时才需要手动封装，否则同一请求会上报两次：
export const observedRequest =
  tracera.getStatus().requestInstrumentation === "readonly_host"
    ? wrapRequest(tracera, uni.request.bind(uni))
    : uni.request;

// 绑定到 App 的 onLaunch。前后台切换由 SDK 通过 uni.onAppShow / uni.onAppHide 自动采集；
// 只有宿主没有这两个 API 时才手动调用 tracera.onAppShow() / tracera.onAppHide()。
export const onAppLaunch = () => tracera.onAppLaunch("cold");

// 分别绑定到当前 Page 的进入和离开回调
export const onPageShow = (route: string) =>
  tracera.reportPageView({ route });
export const onPageHide = () => tracera.onPageHide("navigation");
```

**H5 发行构建必须关闭 `uni` 摇树**，否则工具链会把全局 `uni` 替换为空对象，SDK 无法采集。在 `manifest.json` 中设置：

```json
{ "h5": { "optimization": { "treeShaking": { "enable": false } } } }
```

运行时不可用或编译目标不受支持（例如支付宝、抖音小程序）时，SDK 不会向宿主抛错，也不会上报：它在控制台提示一次，并在 `getDiagnostics()` 中记录 `UNI_RUNTIME_UNAVAILABLE` 或 `UNI_PLATFORM_UNSUPPORTED`。传入的对象不是全局 `uni`（例如 `{ request: uni.request }`）时，`requestInstrumentation` 为 `readonly_host`，业务请求需要用 `wrapRequest` 封装。

它只使用未包装的原始 `uni.request` 进行自身上报，不使用 fetch 或 Beacon；`runtimePlatform` 上报真实编译目标（H5 为 `web`、微信小程序为 `wechat_miniapp`、App 为 `ios` / `android`）并保持 `framework: "uniapp"`。对 `uni.request` 的观测遵循零 Promise 破坏原则，不会向无回调调用注入 `success`/`fail`。宿主拥有客观计时时，才调用 `reportAppStartPerformance` 或 `reportPageRender`，不得估算缺失时长。不同目标的 App/Page 生命周期绑定方式不同，仓库 `consumers/uniapp` 是完整宿主接线参考。

## 微信小程序与小游戏

原生微信小程序与小游戏使用 `@tracera/wechat-miniapp`：

```bash
pnpm add ./tracera-sdk-wechat-miniapp-1.0.0.tgz
```

```ts
import {
  createTraceraWeChatMiniApp,
  createTraceraWeChatMiniGame,
  wrapRequest,
} from "@tracera/wechat-miniapp";

// 微信小程序
export const miniAppClient = createTraceraWeChatMiniApp({
  wx,
  serverUrl: "https://tracera.example.com/api",
  accessKey: "application-access-key",
});

// 只有 wx.request 为只读/冻结属性时才需要手动封装，否则同一请求会上报两次：
export const wxRequest =
  miniAppClient.getStatus().requestInstrumentation === "readonly_host"
    ? wrapRequest(miniAppClient, wx.request.bind(wx))
    : wx.request;

// 微信小游戏（自动采集 wx.onError 与 wx.onMemoryWarning，不伪造 Page View）：
export const miniGameClient = createTraceraWeChatMiniGame({
  wx,
  serverUrl: "https://tracera.example.com/api",
  accessKey: "application-access-key",
});
```

## Angular、Next、Svelte 与 Electron Renderer

这些运行时直接安装并初始化 `@tracera/browser`：

```bash
pnpm add ./tracera-sdk-browser-1.0.0.tgz
```

只在 Browser/Client 生命周期中初始化，并在框架路由完成后调用 `client.reportPageView({ route: pathname })`。当框架路由成为页面权威时，将 `integrations.pageView` 设为 `false`。Electron 只支持 Renderer；不得在 Main Process 初始化 Browser SDK。完整可运行宿主位于仓库 `examples/`。

框架路由完成后报告实际路由，命名可通过 `hooks.resolvePageIdentity` 读取当前匹配的路由元信息。文件路由项目可以在业务代码里将 `/orders/123` 和 `/orders/456` 对应到 `{ key: "/orders/:id", name: "订单详情" }`；只有已确认同一页面的目录才使用同一键。

## 路由与销毁规则

- 传入稳定 Pathname，不包含 Query、Hash 或临时页面状态。
- 一次导航只能由一个 owner 上报；Browser History 与框架适配器不能同时拥有路由。
- 宿主销毁时先恢复框架 Hook，再调用 `client.destroy()` 释放全局 Patch、监听器、定时器和插件。
- SDK 本地 `accepted` 不表示服务端已经接收；最终以 Tracera Admin 中出现的事实为准。

## 支持矩阵

| 运行时 | 当前证据 |
| --- | --- |
| 现代浏览器 | 当前 Playwright Chromium、Firefox 与 WebKit |
| Vue 2 | 2.7 |
| Vue 3 | 3.4–3.x |
| React | 18–19 |
| Nuxt | 3.15–4.x 结构契约中的 Client Runtime |
| UniApp | 源码级预览；确定性宿主测试，并完成 H5、微信小程序与 App 目标构建；未做开发者工具、原生壳或真机验证 |
| 微信小程序与小游戏 | 源码级预览；确定性宿主测试（含冻结 `wx.request` 降级与小游戏错误/内存告警）；未做开发者工具或真机验证 |
| Electron | 仅 Renderer 中的 Browser SDK |

Peer 范围表示仓库已验证的主要契约，不保证每一种平台专属构建工具。正式支持与预览的完整证据边界见[平台选择](./platforms.md)。
