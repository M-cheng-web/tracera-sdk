# @tracera/uniapp

使用 `uni.request` 的 UniApp 运行时。它共享公共 V2 协议，但不声称拥有 Browser 专属的 Beacon 或 DOM 能力。

Client 暴露与 Browser Core 相同的 `getContext()`、`getStatus()`、`on(...)` 和 `off(...)` 通知模型。UniApp 通过 `reportPageView` 与 `onPageHide` 上报显式路由生命周期，并可通过 `onAppLaunch` 上报应用启动。它不会安装 Browser History Patch 或 Browser 专属插件。

宿主拥有客观计时来源时，通过 `reportAppStartPerformance(kind, durationMs)` 与 `reportPageRender(route, durationMs)` 上报。不得估算缺失时长。原生微信小程序适配器从平台 `onReady` 回调上报 `screen_render`；缺少该回调时不伪造时长。

`TRACERA_CLIENT_EVENT.REPORT` 在单次 `uni.request` 尝试边界暴露最终普通 Collect 请求，但不暗示已经送达。包还导出共享的 `getTraceraEventLabelZhCn(event)` 与 `TRACERA_EVENT_LABEL_ZH_CN` 字典，供 zh-CN 用户界面使用。

Tracera 集成保留 `serverUrl + accessKey` 默认值。Custom Server 必须显式设置 `authentication: "custom"`；它可以不提供 Key，并使用与 Browser 相同的最终请求 Header Hook 和不可变、有界 `requestExtensions`。UniApp 上报真实路由，绝不伪造 Browser URL 或声称支持 Browser Beacon。

编译自 UniApp 的应用使用本包。运行时将实际目标映射为 `web`、`ios`、`android` 或 `wechat_miniapp`，并增加 `framework: "uniapp"`。不支持或无法识别的目标会停用采集并记录 `UNI_PLATFORM_UNSUPPORTED` 诊断，既不向宿主抛错，也不上报错误平台。H5 发行构建需要在 `manifest.json` 中设置 `h5.optimization.treeShaking.enable=false`；否则 `uni` 是空对象，SDK 停用采集并记录 `UNI_RUNTIME_UNAVAILABLE`。

`consumers/uniapp` 下的真实 DCloud Consumer 绑定 `onLaunch`、页面 load/show/hide/unload，并从同一源码构建 H5、微信小程序与原生 App 资源。

安装、初始化、App/Page 生命周期和当前预览证据见[框架与运行时](../../docs/frameworks.md#uniapp)与[平台选择](../../docs/platforms.md)。
