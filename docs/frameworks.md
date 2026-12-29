# 框架与运行时

先在 Tracera Admin 创建应用并取得 `serverUrl + accessKey`。Tracera 1.0 中，全部 Web 框架（Vue 2/3、React、Nuxt、Next、Angular、Svelte 与 Electron Renderer）均直接安装 `@tracera/browser`，不再需要独立的框架包装包；UniApp 与 Taro 跨端工程在 H5 与微信小程序编译目标上分别直接复用 `@tracera/browser` 与 `@tracera/wechat-miniapp`。同一 JavaScript Realm 只能存在一个活动 Client。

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
  appVersion: "1.0.0",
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
  appVersion: "1.0.0",
});
```

## UniApp（Vue 3，H5 + 微信小程序）

Tracera 不维护独立的 `@tracera/uniapp` 跨端大包。UniApp Vue 3 工程在 **H5** 目标复用 `@tracera/browser`，在 **微信小程序（`mp-weixin`）** 目标复用 `@tracera/wechat-miniapp`；请在 Tracera 中分别为 Web/H5 与微信小程序创建两个独立应用并绑定各自的 `accessKey`：

```bash
pnpm add ./tracera-sdk-browser-1.0.0.tgz ./tracera-sdk-wechat-miniapp-1.0.0.tgz
```

在 `src/main.ts` 顶层（**必须在 `createApp()` 与挂载之前执行**）通过条件编译初始化，确保微信小程序产物中 `createTraceraWeChatMiniApp(...)` 先于 `App(...)` / `Page(...)` 注册且 H5/微信两端互不打入对方依赖：

```ts
// src/main.ts
import { createSSRApp } from "vue";
import App from "./App.vue";

// #ifdef H5
import { createTracera } from "@tracera/browser";
export const tracera = createTracera({
  serverUrl: "https://tracera.example.com/api",
  accessKey: import.meta.env.VITE_TRACERA_H5_KEY,
  appVersion: "1.0.0",
});
// #endif

// #ifdef MP-WEIXIN
import { createTraceraWeChatMiniApp } from "@tracera/wechat-miniapp";
export const tracera = createTraceraWeChatMiniApp({
  serverUrl: "https://tracera.example.com/api",
  accessKey: import.meta.env.VITE_TRACERA_WX_KEY,
  appVersion: "1.0.0",
});
// #endif

export function createApp() {
  const app = createSSRApp(App);
  app.config.globalProperties.$tracera = tracera;
  return { app };
}
```

SourceMap 注入与上传：在 `vite.config.js` 中直接挂载 `@tracera/browser/sourcemaps` 的 `traceraViteSourceMapsPlugin()` 并开启 `build.sourcemap: true`。H5 构建会在 `dist/build/h5` 直接产出 `.map` 与 `tracera-debug-id-manifest.json`；`mp-weixin` 构建会把配对 `debugId` 注入到 `app.js` 等 chunk 中，CI 上传时对实际生成 `.map` 的目录运行 `tracera-cli symbols upload`。

> **明确不支持边界**：支付宝/抖音/百度/快手/鸿蒙小程序与 UniApp App-Plus / UniApp X 原生壳不在 Tracera 1.0 官方支持范围内。需要原生 App 崩溃与符号还原请使用 iOS / Android 原生 SDK。

## Taro（React / Vue，H5 + 微信小程序）

Tracera 不维护独立的 `@tracera/taro` 包装包。Taro 4 工程通过 **多端文件约定（`src/tracera.h5.ts` 与 `src/tracera.weapp.ts`）** 在编译期彻底隔离两端依赖，避免把浏览器 `web-vitals` 打进微信小程序包：

```ts
// src/tracera.h5.ts（仅 H5 构建解析）
import { createTracera } from "@tracera/browser";

export const tracera = createTracera({
  serverUrl: "https://tracera.example.com/api",
  accessKey: process.env.TARO_APP_TRACERA_H5_KEY || "",
  appVersion: "1.0.0",
});
```

```ts
// src/tracera.weapp.ts（仅微信小程序构建解析）
import { createTraceraWeChatMiniApp } from "@tracera/wechat-miniapp";

export const tracera = createTraceraWeChatMiniApp({
  serverUrl: "https://tracera.example.com/api",
  accessKey: process.env.TARO_APP_TRACERA_WEAPP_KEY || "",
  appVersion: "1.0.0",
});
```

在 `src/app.ts` 第一行引入 `./tracera`（Taro 编译 `weapp` 时会先执行入口模块 `common.js`，再调用全局 `App(createReactApp(...))`，因此 SDK 会完整拦截 `App`/`Page`/`Component`/`wx.request`）。在 `config/index.js` 开启 `mini: { enableSourceMap: true, sourceMapType: "source-map" }` 与 `h5: { enableSourceMap: true }`，构建完成后对 `dist/weapp` 和 `dist/h5` 分别运行：

```bash
node node_modules/@tracera/wechat-miniapp/tools/tracera-sourcemaps.mjs inject --dir dist/weapp
TRACERA_SYMBOL_KEY=sym_... node node_modules/@tracera/wechat-miniapp/tools/tracera-cli.mjs symbols upload \
  --server-url https://tracera.example.com/api --dir dist/weapp --release 1.0.0 --strip
```

> **明确不支持边界**：支付宝/抖音/百度/快手/鸿蒙小程序与 Taro RN 不在 Tracera 1.0 官方支持范围内。

## Angular、Next、Svelte 与 Electron Renderer

这些运行时直接安装并初始化 `@tracera/browser`：

```bash
pnpm add ./tracera-sdk-browser-1.0.0.tgz
```

只在 Browser/Client 生命周期中初始化，并在框架路由完成后调用 `client.reportPageView({ route: pathname })`。当框架路由成为页面权威时，将 `integrations.pageView` 设为 `false`。Electron 只支持 Renderer（共用 `@tracera/browser` 运行时契约，不单独维护 Electron 壳 E2E）；不得在 Main Process 初始化 Browser SDK。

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
| Nuxt | 3.15–4.x Client 生命周期直接复用 `@tracera/browser` |
| 微信小程序与小游戏 | 确定性宿主测试（含冻结 `wx.request` 降级、`Retry-After` 退避与小游戏错误/内存告警）+ 开发者工具自动化探针 |
| UniApp（H5 / `mp-weixin`） | 复用 `@tracera/browser` 与 `@tracera/wechat-miniapp`，通过基于 Vite Vue 3 的双目标条件编译模拟烟测（离线 `.tgz` 零 DOM/`web-vitals` 泄漏、Hook 时序与 `.vue` SourceMap Debug ID 注入；未运行 `@dcloudio` 官方 CLI 编译器） |
| Taro（H5 / `weapp`） | 复用 `@tracera/browser` 与 `@tracera/wechat-miniapp`，通过基于 Vite React 19 的双目标多入口别名模拟烟测（离线 `.tgz` 零 DOM/`web-vitals` 泄漏、Hook 时序与 `.tsx` SourceMap Debug ID 注入；未运行 `@tarojs` 官方 CLI 编译器） |
| Electron | 仅 Renderer 中共用 `@tracera/browser` 契约（不宣称独立 Electron 壳 E2E） |

`@tracera/browser` 不声明框架侧 `peerDependencies`，各运行时与构建工具的正式支持和实测证据边界见[平台选择](./platforms.md)。
