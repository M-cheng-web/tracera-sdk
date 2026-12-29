# 只选择一个主应用包

正常使用 Tracera 时，先在 Admin 创建应用或主机并取得 `serverUrl + accessKey`。Tracera 1.0 提供 **5 个官方应用端目标**，对应 5 个独立应用离线交付 ZIP，请按真实运行端选择下表唯一对应的主包，再进入[应用 SDK 开始使用](./guide.md)或[框架与运行时](./frameworks.md)；主机监控不使用应用包，直接进入[系统 Agent 文档](../agent/system/README.md)。

## 当前证据等级

| 运行时家族 | 当前证据 | 含义 |
| --- | --- | --- |
| Browser（含 Vue 2/3、React、Nuxt、Next、Angular、Svelte、Electron Renderer 与 UniApp/Taro H5） | 端到端链路（Electron Renderer 共用 `@tracera/browser` 契约） | 通过 Package Build、单元测试、Chromium/Firefox/WebKit 三浏览器宿主语义、独立 tarball 消费与 Tracera 全栈闭环验收；Electron Renderer 共用 `@tracera/browser` 运行时契约，不单独维护 Electron 壳子 E2E。 |
| 微信小程序（含 UniApp `mp-weixin` / Taro `weapp`）与微信小游戏 | 确定性宿主测试 + 开发者工具闭环 | 已有公共 API、Adapter/Core 所有权、协议输出、确定性测试与微信开发者工具自动化验证；真机验收按发版前物理真机点检阶段执行。 |
| iOS（Apple）与 Android | 确定性原生测试 + 模拟器活体闭环 | 已有原生源码（含 Apple 静态 KSCrash、Android 16 KB 页对齐原生库）、持久 SQLite Outbox、符合性测试、脱仓消费者编译与 iOS Simulator / Android Emulator 真崩溃恢复与符号还原验证；物理真机与商店构建归属发版前真机点检阶段。 |

这些标签描述验证证据，不代表第二套协议或不同实现路径。所有端必须遵守同一套严格 V2 Schema，不能创造私有事件名称。目标编译只证明代码、依赖与接线可以构建；获得对应运行证据前，不得宣传为已经通过真机或生产业务验证。

按拥有应用运行时的技术选择包。同一进程不得安装两个主 SDK。

| 应用端目标（5 端矩阵） | 安装内容 | 运行时 owner |
| --- | --- | --- |
| Browser、H5、Vue 2/3、React、Nuxt、Next、Angular、Svelte、Electron Renderer、UniApp H5、Taro H5 | `@tracera/browser`（可选 `@tracera/plugin-record-screen`、`@tracera/plugin-page-spy`） | Web Core |
| 微信小程序（原生、UniApp `mp-weixin`、Taro `weapp`） | `@tracera/wechat-miniapp`（`createTraceraWeChatMiniApp`） | MiniApp Core + `wx` Adapter |
| 原生微信小游戏 | `@tracera/wechat-miniapp`（`createTraceraWeChatMiniGame`） | MiniApp Core + `wx` MiniGame Adapter |
| Swift 或 Objective-C iOS 应用 | Swift Package / CocoaPods `Tracera` | Apple 原生 Core |
| Kotlin 或 Java Android 应用 | Maven `io.tracera:tracera-android` | Android 原生 Core |

每种默认初始化只需要服务端 URL 与该应用的 Access Key。自定义认证、最终 Header、事件 Hook 与采集类别属于高级选项。

## 跨端框架边界（UniApp / Taro）

Tracera 1.0 不提供独立的跨端大包（不维护 `@tracera/uniapp` 或 `@tracera/taro`），也不发布不稳定/预览版跨端适配器：

- **支持的编译目标**：UniApp（Vue 3）与 Taro（React/Vue）在编译到 **H5** 时直接复用 `@tracera/browser`，编译到 **微信小程序**（`mp-weixin` / `weapp`）时直接复用 `@tracera/wechat-miniapp`，通过构建期条件编译（`// #ifdef H5` / `// #ifdef MP-WEIXIN` 或 `process.env.TARO_ENV`）分别绑定对应 Tracera 应用的 `accessKey`（两套运行域必须分别建应用，严禁混用 Key）。详见[框架与运行时](./frameworks.md)。
- **明确不支持的编译目标**：支付宝/抖音/百度/快手/鸿蒙等非微信端小程序、UniApp App-Plus / UniApp X 原生壳（无法获得可靠的原生 Mach-O/ELF 崩溃与符号表闭环）、Taro RN。需要原生 App 监控请直接接入 iOS / Android 原生 SDK。

## 小程序与小游戏

`@tracera/wechat-miniapp` 在真实宿主 `App`、`Page`、`Component`、`Behavior` 和 `wx.request` 上安装“先比较再恢复”的 Wrapper，并对所有可选宿主 API（如 `wx.getNetworkType`、`wx.onNetworkStatusChange`、`wx.getPerformance`、`wx.offShow` 等）执行安全存在性检测与降级，缺失 API 绝不抛错。微信小程序中以 `Component(...)` 构造的页面会通过运行时 `this.route` 自动采集 `page_view` / `screen_render` / `page_end`，普通 UI 子组件不会触发页面事件，且会完整保留 `behaviors` 中的方法链（遇到初始化前注册的不透明外部 `behavior` 时绝不覆写未声明方法）。

- **零 Promise 破坏**：包装 `wx.request` 时，若业务调用方未传入 `success`/`fail` 回调，SDK 绝不注入回调函数（避免破坏微信原生 Promise 返回语义），而是忠实包装返回的 Promise，同时保留 `.abort()` 等 RequestTask 行为。
- **只读/冻结 `wx.request` 兜底与 `wrapRequest`**：若宿主环境将 `wx.request` 设为只读或不可配置（`Object.defineProperty` / 赋值失败），SDK 会把请求采集状态标记为 `readonly_host` 并输出 `READONLY_HOST` 诊断，不会抛出异常；此时业务代码可直接调用 `client.wrapRequest(wx.request)`（或顶层导出 `wrapRequest(client, requestFn)`）显式封装自有 HTTP 客户端。SDK 自身上报始终保留未包装的原始请求函数引用。
- **背压与 `Retry-After`**：传输层收到服务端 `429` / `503` 时会解析 `Retry-After` 响应头，按服务端退避窗口暂停后续发送，避免在过载或限额触发时持续打空队列。
- **微信小游戏**：使用 `createTraceraWeChatMiniGame`，通过 `wx.onError` 采集 `error/javascript`（附带 `bundlePath`/`debugId`/`frames`）并通过 `wx.onMemoryWarning` 采集内存告警（`error/handled`，`severity: "warning"`）。小游戏没有 `Page`，绝不会伪造 View；Tracera 服务端对小游戏的错误率、稳定率与告警统一以 Session 数为权威分母。

原生微信小程序 `Page.onReady`（以及 `Component` 页面 `methods.onReady`）是唯一自动首屏渲染里程碑，并产生 `performance:screen_render`；缺少它时，对应事实也缺失。SDK 绝不估算缺失计时。

## 原生（iOS / Android）

Apple 与 Android 每个进程各有一个持久 Outbox。Android 非主进程使用独立子目录，崩溃记录与现场文件互不覆盖。`optOut()` 会删除本机全部未上报数据，详见 [原生可靠性](native.md#隐私退出)。Event ID 与采集时 Client、Session、User、View 及技术 Build Identity 会跨重试保留。HTTP 成功响应不等于接收成功：只有匹配的四态 V2 `deliveryReceipt` 才移除已处理的 ID。

两个原生运行时都会观察当前网络 Transport，但不读取永久设备标识，并将结果保存在采集时上下文。iOS 生命周期集成在首次激活时基于进程启动时间自动采集冷启动耗时（自动过滤 iOS `ActivePrewarm=1` 预热与超 60 秒后台启动），并在后续前后台切换采集热启动耗时；SwiftUI 应用可直接使用 `.traceraScreen("Route", name: "页面名")` 修饰符（兼容重叠转场与 Session 轮换），网络层可通过 `TraceraURLSession(client:session:)` 复用宿主已有 `URLSession` 并覆盖 `data`、`upload` 与流式 `bytes`（SSE）。Android Activity Screen 是默认 owner。Fragment 应用可以安装 `TraceraFragmentIntegration`，Compose Destination 可以调用 `TraceraComposeScreen`；这些应用需要关闭 `enableActivityScreenIntegration`，确保一次 Screen 跳转仍只有一个 owner。

Electron Main Process 监控不是独立应用 SDK。Renderer 遥测使用 `@tracera/browser`；需要机器健康信息时使用 `tracera-agent`。
