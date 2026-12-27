# `@tracera/wechat-miniapp`

原生微信小程序、UniApp（`mp-weixin`）、Taro（`weapp`）与微信小游戏统一使用本包。

```ts
import { createTraceraWeChatMiniApp } from "@tracera/wechat-miniapp";

const tracera = createTraceraWeChatMiniApp({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "public-project-key",
});
```

微信小游戏使用独立入口，明确关闭页面事实并使用
`wechat_minigame` Runtime/Profile：

```ts
import { createTraceraWeChatMiniGame } from "@tracera/wechat-miniapp";

const tracera = createTraceraWeChatMiniGame({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "public-project-key",
});
```

默认集成保留宿主已有的 `App`、`Page`、请求、错误与 Promise 拒绝处理器。宿主提供相应能力时，还会使用可移除的 `getNetworkType`/网络状态 Hook 和显式应用启动 Performance Entry；路由导航 Entry 会被忽略。将 `integrations.networkStatus` 或 `integrations.performance` 设为 `false`，可分别关闭这些独立 Observer。没有 `Page` 的小游戏只上报应用生命周期、网络、错误、性能与显式事实。

可选 `requestExtensions` 是不可变的初始化 Metadata，共享公共 V2 的 16 KiB 限制，并计入每次 Collect 的字节预算。事件过滤与脱敏仍由 `beforeEvent` 负责。

当前证据等级、主包选择和公共生命周期边界见[平台选择](../../docs/platforms.md)。
