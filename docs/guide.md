# 开始使用

本页是 Browser、H5 以及全部 Web 框架（Vue 2/3、React、Nuxt、Next、Angular、Svelte、Electron Renderer）的主接入路径。正常使用 Tracera 时：

1. 在 Admin 新增接入应用，并选择与真实运行端一致的应用类型。
2. 在应用详情取得 `serverUrl + accessKey`（如需上传 Source Map，再申请项目级 `TRACERA_SYMBOL_KEY` `sym_...`）。
3. 按本页初始化 `@tracera/browser`；各 Web 框架路由与错误接入，以及 UniApp / Taro 与微信小程序/小游戏请继续阅读[框架与运行时](./frameworks.md)。
4. 可先通过 `POST {serverUrl}/collect-verify` 验证连通性、认证与能力边界（零落库、零配额消耗），再在真实应用中产生访问或错误，返回 Admin 确认服务端已经出现首批事实。

如果目标是系统主机，不要安装应用 SDK，请改用[系统 Agent](../agent/system/README.md)。

## 安装 Browser SDK

> Tracera SDK 不发布到 npm Registry。请从同版本 `tracera-release` 下载 `tracera-sdk-browser-<version>.zip`（解压得到离线 `.tgz` 与配套 `SKILL.md`），或在本仓库本地构建后离线安装：

```bash
pnpm add ./tracera-sdk-browser-1.0.0.tgz
```

```ts
import { createTracera } from "@tracera/browser";

const tracera = createTracera({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "your-public-collect-key",
  environment: "production",
  integrations: {
    pageView: true,
    http: true,
    errors: true,
    performance: true,
    click: { attribute: "data-tracera-track-id" },
    exposure: true,
    blankScreen: false,
  },
});
```

在 Vue 2/3、React、Nuxt、Next、Angular、Svelte 与 Electron Renderer 中，均直接安装 `@tracera/browser` 作为唯一采集 Core，无需额外框架包装包。不要同时初始化两个主 Client。完整路由与错误接线配方见[框架与运行时](./frameworks.md)。

`serverUrl` 是绝对 HTTP(S) 服务地址，可带或不带末尾 `/api`（SDK 会自动规范化为 `.../api`）。带凭据、Query String 或 Fragment 的地址会被拒绝。对于 `https://host/base` 或 `https://host/base/api`，Collect 地址是 `https://host/base/api/collect`，连通性探针地址是 `https://host/base/api/collect-verify`，符号上传票据地址是 `https://host/base/api/symbols/upload-tickets`，PageSpy Client 地址是 `https://host/base/tracera/pagespy-client/`。

Access Key 是公开的浏览器采集凭据，不是服务端机密。它只用于 Tracera 默认传输与 Beacon 认证，绝不会写入事件、状态快照或持久 Client 存储。Tracera 用户不需要认证 Hook。

## 采集策略

Tracera 可以在普通 Collect 成功响应中返回短期、带版本的采集策略，不使用轮询路由。Browser SDK 将其应用到后续采集事件，并在本地保存最后一个有效且未过期的策略。策略缺失、格式错误或过期绝不会阻塞宿主应用；过期后 SDK 恢复默认值。

本地字段具有最终权威。只要 `collection` 显式提供某个开关、采样率或 URL 排除列表，Admin 远程配置就不能修改它。因此，显式空 URL 列表会保持为空；只有宿主省略本地字段时，远程 URL 列表才生效：

```ts
createTracera({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "public-browser-key",
  collection: {
    errorEnabled: true,
    ignoredPageUrlPrefixes: ["https://app.example.com/internal/"],
    ignoredHttpUrlPrefixes: ["https://api.example.com/health/"],
    detailSessionSampleRate: 0.5,
  },
});
```

URL 规则只比较脱敏后的 Origin 与 Pathname 前缀。详情采样按 Session 确定：Session 开始时选中的结果在整个 Session 中保持不变。网络、资源性能与交互详情遵循该结果；错误事实、基础页面事实与显式自定义事件不进行概率采样。错误触发录屏仍由录屏插件控制，不受该策略独立采样。

## 上报应用事实

```ts
tracera.track("checkout_started", { cartSize: 3 });
tracera.reportMetric("search_results", 18, { unit: "items" });
tracera.reportError(new Error("payment widget failed"), { severity: "error" });
tracera.setUser({ id: "user-1042", name: "张三" });
tracera.setTags({ tenant: "cn-east", experiment: "b" });
```

这些调用返回带类型的本地结果：`accepted`、`dropped` 或 `rejected`。`accepted` 只表示事实通过本地采集边界；错误在进入共享队列前，可能仍在等待有界录屏附件任务。它绝不表示服务端已接收事件。`flush()` 会先在固定预算内等待已接受的附件任务，然后在当前 best-effort 传输尝试结束后完成。

自定义事件应表示少量、稳定且已经发生的业务事实。设计埋点时，应先确认路由入口、表单提交、服务端成功回调和稳定成功状态，再为每个必要事实确定事件 code、业务名称、目标文件和触发时机。点击只能证明点击发生；“申请成功”“支付完成”等有效结果应在真实完成回调或状态提交后单独上报，不能由按钮文案或 URL 推断。认证后使用 `setUser()` 设置稳定业务用户 ID，退出时清除。Tracera 会在用户提问时基于这些真实事件临时分析步骤与留存，不要求在平台再维护一套业务路径。

推广链接使用标准 `utm_source`、`utm_medium`、`utm_campaign`、`utm_content` 和 `utm_term`。Browser/H5 会在新 Session 建立时冻结合法的首次入口值；不要把完整 Query、广告点击 ID、Token 或任意参数复制到事件 Data、Tag 或自定义渠道字段。完成接入后，应在获得目标环境授权的前提下，用真实 SDK 请求分别验证埋点事件、Session、业务用户与渠道事实已被 Tracera 接收；本地 `accepted` 或 Mock 只证明客户端边界。

```ts
await tracera.flush();
```

## 身份

- `clientId` 是 SDK 生成的匿名浏览器安装 ID，不代表自然人或物理设备身份。
- `sessionId` 表示一个有界 RUM Session。
- `viewId` 表示一个页面或 SPA View。
- `userId` 是宿主提供的稳定应用账号 ID；`userName` 是可选、可变化且不唯一的展示名称。

本地存储不可用时，SDK 使用当前页面、进程或应用生命周期内的身份。RUM Session 会通过各平台的应用私有存储恢复，并在默认 30 分钟空闲超时或固定 12 小时绝对生命周期后，于下一次采集或重新进入前台时自动轮换；空闲超时可在 1 分钟至 24 小时之间配置。`setUser(null)`（以及 `clearUser()`）在存在已登录用户时会原子清除账号 ID 与名称、清空内存与持久化面包屑，并轮换 `sessionId`（Browser 同步广播同源标签页轮换会话），防止跨账号串号或录屏残留；`clientId` 保持不变。`resetSession()` 只用于显式产品决策，它会冻结旧 Session 批次，再轮换 `sessionId` 与当前 View，同时保留 `clientId` 与当前业务用户。

Browser/H5 在新 Session 建立时自动读取标准 `utm_source`、`utm_medium`、`utm_campaign`、`utm_content`、`utm_term`，并把首次出现的合法值冻结为该 Session 的首触渠道。SPA 跳转和后续页面参数不会覆盖；业务代码不需要额外初始化渠道，也不应把完整查询参数复制到自定义事件。

## 生命周期

由于 fetch、XHR、History、Console 与全局错误监听都是全局资源，每个 JavaScript Realm 只允许一个活动 Browser Client。创建新 Client 前先销毁旧 Client：

```ts
await tracera.destroy();
```

`destroy()` 会立即停止新采集，以逆序移除插件与 Collector，按照先比较再恢复的语义还原 Patch，记录一个 `page_end`，执行一次有界的最终普通 Flush，并且保持幂等。页面切换至后台（`visibilitychange` -> `hidden`）时，SDK 会使用 `fetch(..., { keepalive: true })` 在 `<= 48 KiB` 严格预算内发送队列批次；浏览器 `pagehide` 使用单独的单个 `page_end` Beacon（同样受 `<= 48 KiB` / `32 KiB` 严格限制），绝不会清空普通队列。SPA 导航与空闲 Session 轮换会原子提交 `(url, route, pageIdentity)` 快照，不会产生撕裂的路由与会话组合。

## 接入自检与 Source Map 符号化

- **只读探针 `POST {serverUrl}/collect-verify`**：在正式上报前，可用与 Collect 相同的 `x-tracera-access-key` 和规范 V2 Payload 调用 `POST {serverUrl}/collect-verify`。接口独立于 `/api/collect` 前缀且支持 CORS，返回 `{ ok, authOk, licenseState, protocolErrors, capabilityIssues }`，零写库、零配额消耗，也不污染真实拒收缓存。
- **JS Source Map 与 SRI 安全钩子**：使用仓库内置的零依赖工具 `tools/tracera-sourcemaps.mjs`（支持 Vite、Rollup、Webpack、esbuild）在 `generateBundle` / `processAssets` 阶段、chunk 哈希与 SRI 计算**之前**成对注入确定性 `debugId` 到 JS Bundle（`globalThis.__TRACERA_DEBUG_IDS__` 与 `//# debugId=<uuid>`）与 `.map` 文件，并输出 `tracera-debug-id-manifest.json`。CI 中凭项目级 `TRACERA_SYMBOL_KEY`（`sym_...`）运行 CLI 上传并在收到不可变回执后再剥离公开 `.map`，详情见[原生可靠性与调试制品](./native.md)。

## 自部署 Tracera

在 Tracera 中创建应用，从应用详情复制平台给出的 `serverUrl + accessKey`；不要根据 `projectId` 自行拼接凭据。Browser `serverUrl` 的最后一个路径段固定为 `/api`。自部署环境负责 Origin 策略、限流和服务端 License。SDK 不解释商业状态，也不会重试被拒绝的请求；限流与临时不可用时的处理见[发送与重试](./operations.md#发送与重试)。

完成初始化后，在真实页面产生一次访问、请求或错误，再回到 Admin 检查统计概览、事件或会话。SDK 返回本地 `accepted` 只表示通过本地采集边界，不能替代 Admin 中的服务端接收结果。

删除 Admin 应用会立即使旧 Access Key 失效，但不会修改已经发布的业务代码。完整移除时，还需要从业务项目移除初始化和依赖并重新发布；升级则由业务项目更新依赖、验证显式变更后重新发布。当前 Suite 尚未正式发布，稳定版本和迁移要求以未来 Release 与根 `CHANGELOG.md` 为准。

## 自定义服务端

设置 `authentication: "custom"`，在接收端安装 `@tracera/protocol`，并用 `parseCollectRequestTolerant` 与 `parseBeaconRequest` 处理输入。Custom Server 不需要伪造 Tracera Access Key。只有服务需要 Bearer 或自定义 Header 时才使用 `resolveRequestHeaders`；只有同时接收页面退出 Beacon 时才使用 `beforeBeacon`。服务可以按自身策略接收、聚合或拒绝；如果实现插件控制，必须使用严格 Control Envelope。参见 [Client API](./api.md) 与[服务端实现](./server.md)。宽容解析会列出被跳过与被拒绝的事件，应写入回执，不得静默丢弃，也不得接收旧协议 Payload。
