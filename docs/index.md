---
layout: home
title: Tracera SDK
hero:
  name: Tracera SDK
  text: 客观事实、严格契约、有界成本。
  tagline: 面向自部署 Tracera 或协议兼容服务端的生产级开源 SDK。
  actions:
    - theme: brand
      text: 应用 SDK 接入
      link: /guide
    - theme: alt
      text: 系统 Agent 接入
      link: https://github.com/M-cheng-web/tracera-sdk/blob/main/agent/system/README.md
features:
  - title: 严格且可移植
    details: 一套公共 V2 应用契约、严格解析器、确定性路由，不存在隐藏传输兜底。
  - title: 对宿主安全
    details: 有界队列与 Hook、先比较再恢复的 Patch、隔离故障和完整资源销毁。
  - title: 可选高级能力
    details: PageSpy 与 rrweb 录屏是独立插件，只在 client.use() 后加载。
---

Tracera SDK 采集客观的应用与系统事实。应用 SDK 使用平台中立的公共 V2 协议；系统 Agent 使用自己的出站线协议。身份解析、License 执行、持久存储、聚合、商业能力和 Admin 行为都属于服务端。

> 当前 Suite 尚未正式发布。仓库中的源码、文档和本地候选构建用于开发与验收；项目不通过 npm Registry 交付，目标平台支持以同版本发布证据为准。

仓库以根 `VERSION` 中的 Suite 版本同步生成 6 个应用端目标 ZIP（Browser、UniApp、微信小程序、微信小游戏、iOS、Android）与 4 个主机 Agent 目标 ZIP，再由同级 `tracera-release` 统一组装。请从[平台选择](/platforms)中只选择一个主应用包；Browser 可选插件（`@tracera/plugin-record-screen`、`@tracera/plugin-page-spy`）与源码映射钩子（`tools/tracera-sourcemaps.mjs`）均是 Browser 运行时的扩展，不是第二个 Client。

普通 Tracera 用户应先在 Admin 创建应用或主机并取得 `serverUrl + accessKey`，然后选择[应用 SDK](/guide)、[框架与运行时](/frameworks)、[可选插件](/plugins)或[系统 Agent](https://github.com/M-cheng-web/tracera-sdk/blob/main/agent/system/README.md)。Admin 展示服务端实际接收结果，本仓库负责端侧安装、初始化、能力、升级、卸载和排障。

将 SDK 与自部署 Tracera 一起使用可获得完整产品。Custom Server 也可以实现公共 Collect、Beacon 与 Artifact 契约，但本仓库不是 Tracera Admin、存储、PageSpy Relay、License、AI 或部署系统的开源替代品。
