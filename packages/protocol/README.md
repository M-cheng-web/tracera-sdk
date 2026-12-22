# @tracera/protocol

这是由各 SDK 与 Tracera Node.js 服务端共享、经过严格运行时校验的 V2 应用遥测契约。该包是完整受支持的 Node.js 服务端契约：导出线协议类型、固定协议值、限制、路由，以及严格的请求/响应解析器。它与平台无关，不依赖 DOM，也不包含 Tracera 产品 License 行为。

语言中立的 Schema、Catalogue、Limit 与符合性 Fixture 位于仓库 `protocol/` 目录，因此 Apple、Android 与贡献者能够证明线协议兼容性。它们不代表分别支持 Java、Go、C# 或其他服务端 SDK；Custom Server 作者需要自行负责对应语言绑定、存储、认证与运维实现。

线协议权威见[公共应用遥测协议 V2](../../docs/protocol.md)；自建接收端边界见[实现兼容服务端](../../docs/server.md)。
