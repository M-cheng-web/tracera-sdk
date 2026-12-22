# @tracera/browser

Browser 运行时负责页面浏览、错误、HTTP 事实、性能、点击和曝光采集。可选 PageSpy 与录屏能力分别由独立插件提供，并且只在 `client.use(...)` 后加载。

`client.on(...)` 可以重复注册状态、诊断、采集决策、最终普通 Collect 尝试、View 变化与 Session 变化等本地通知；它返回一个释放函数，并有对应的 `client.off(...)`。请使用导出的 `TRACERA_CLIENT_EVENT` 常量，不要手写事件名称。`REPORT` 在单次传输尝试前立即携带最终请求，但绝不声称服务端已经接收。

zh-CN 界面需要展示内置事件名称时，使用 `getTraceraEventLabelZhCn(event)` 或导出的 `TRACERA_EVENT_LABEL_ZH_CN` 字典。协议 Payload 本身保持语言中立。

`client.getContext()` 返回当前不可变的 Client/Session/View 快照。匹配的 `ClientContextSnapshot`、事件映射、协议事件与插件契约类型都会从包声明中导出。

Tracera 路径只需要 `serverUrl` 与 `accessKey`。显式接入 Custom Server 时，可以选择 `authentication: "custom"`、最终请求 Header 解析、不可变且有界的 `requestExtensions`，以及独立的 Beacon Body Hook。`client.getDiagnostics()` 为监听器注册前发生的失败保留一份有界本地摘要；它不是发送日志，也不是服务端接收日志。

安装、初始化和首次数据验证见[开始使用](../../docs/guide.md)；完整公共表面见[Client API 与 Hook](../../docs/api.md)。
