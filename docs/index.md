# Tracera SDK 文档

> 客观事实、严格契约、有界成本。面向自部署 Tracera 或协议兼容服务端的开源应用 SDK 与系统监控 Agent 套件。

Tracera SDK 采集客观的应用与系统事实。应用 SDK 使用平台中立的公共 V2 协议；系统 Agent 使用自己的出站线协议。身份解析、License 执行、持久存储、聚合、商业能力和 Admin 行为都属于服务端。

> 当前 Suite 尚未正式发布。仓库中的源码、文档和本地候选构建用于开发与验收；项目不通过 npm Registry 交付，目标平台支持以同版本发布证据为准。

仓库以根 `VERSION` 中的 Suite 版本同步生成 5 个应用端目标 ZIP（Browser、微信小程序、微信小游戏、iOS、Android）与 4 个主机 Agent 目标 ZIP，再由同级 `tracera-release` 统一组装。请从[平台选择](./platforms.md)中只选择一个主应用包；Browser 可选插件（`@tracera/plugin-record-screen`、`@tracera/plugin-page-spy`）与源码映射钩子（`tools/tracera-sourcemaps.mjs`）均是 Browser 运行时的扩展，不是第二个 Client。

## 文档导航

### 开始接入

- [平台选择](./platforms.md)：5 端应用矩阵与当前证据等级
- [应用 SDK 开始使用](./guide.md)：Web / H5 / 浏览器安装、初始化、采集策略与 `/api/collect-verify` 自检
- [框架与运行时](./frameworks.md)：Vue 2/3、React、Nuxt、Next、Angular、Svelte、Electron Renderer、UniApp / Taro（H5 与微信小程序目标）与原生微信小程序/小游戏
- [可选插件](./plugins.md)：PageSpy 与 rrweb 录屏插件（按需 `client.use()` 加载）
- [系统 Agent](../agent/system/README.md)：Linux / macOS / Windows 主机监控 Agent 安装、升级、卸载与排障

### SDK 参考与协议

- [Client API 与 Hook](./api.md)：完整配置参考、公共方法与事件监听
- [Pipeline 架构](./architecture.md)：能力所有权矩阵、主链路、Collector 与插件契约
- [公共应用遥测协议 V2](./protocol.md)：Collect V2、Beacon、Artifact 与控制面线协议
- [原生可靠性与调试制品](./native.md)：Apple / Android SQLite WAL Outbox、Crash 边界、Source Map 与符号上传
- [实现兼容服务端](./server.md)：消费 `@tracera/protocol` 与实现协议兼容 Receiver 的边界
- [限制、隐私与运维](./operations.md)：隐私合规（PIPL/Consent-First）、资源预算与常见问题排查
- [本地示例](./examples.md)：独立运行框架示例与本地联调顺序
- [设计背景](./design-principles.md)：可移植边界与 Tracera 优先原则
- [Suite 发布手册](./releasing.md)：候选制品校验与三仓统一离线签名发版边界

将 SDK 与自部署 Tracera 一起使用可获得完整产品。Custom Server 也可以实现公共 Collect、Beacon 与 Artifact 契约，但本仓库不是 Tracera Admin、存储、PageSpy Relay、License、AI 或部署系统的开源替代品。
