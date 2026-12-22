# 为什么这样设计 SDK

Tracera 应用 SDK 同时承担两项工作，但不能因此变成两个产品：既要成为接入 Tracera 最快且受支持的路径，也要成为兼容协议服务可消费的公共遥测 Client。因此默认行为由 Tracera 拥有；只有服务端确实存在差异的少量边界才提供可移植能力。系统 Agent 是同一版本 Suite 中的独立协议域。

## 可移植部分

- Collect、Beacon、Artifact 与插件 Control 线契约公开并经过严格解析。
- `accessKey` 生成 Tracera 默认认证；`resolveRequestHeaders` 可为自定义服务替换最终数据面 Header。
- `beforeBeacon` 提供 `sendBeacon` 所需的精简 Body 扩展，因为后者无法设置任意 Header。
- `checkRequest` 可将应用响应中已经暴露的 Header 映射为公共 `requestId` 与 `traceId` 事实，而不修改应用请求。
- 不可变 `requestExtensions` 与事件 `attributes` 可以携带有界的客户自有 Metadata，同时不改变公共事件目录。

这些扩展点不会把 SDK 变成网络中间件框架。Route、Method、Event Identity、Protocol Version、Limit 与安全行为始终固定。

## 坚持 Tracera 优先的部分

Tracera 用户只提供服务端 URL 与公开 Access Key。SDK 创建预期 Header、Route 与插件握手；用户不配置 Transport、ACK、Retry、PageSpy Relay 或 Artifact Storage。PageSpy 与录屏保持官方可选插件，因为它们的服务端协议属于完整 Tracera 产品体验。

认证、License、持久接收、存储、聚合、业务指标与 Admin 展示仍是服务端职责。Custom Service 可以接收公共契约，但 SDK 不复刻这些系统。

## 版本边界

Package Version、自动产生的 `sdkVersion`、线协议 `schemaVersion`、插件 `apiVersion` 与部署 Revision 是技术兼容事实，必须显式存在。`appVersion` 是 Tracera 一等客观采集维度（原生 iOS/Android 默认从安装包元数据读取，微信小程序可从账号信息自动读取，Web/UniApp 由构建或初始化显式注入），与 `userId`/`userName`、`sessionId` 共同构成版本、用户、会话三维客观诊断基座；SDK 仍不创建任意用户画像表或非标准业务属性模型。

## 端到端流程

```mermaid
flowchart LR
  Host[宿主应用] --> Collector[Collector 或公共采集 API]
  Collector --> Candidate[有界事件 Candidate]
  Candidate --> Pipeline[共享校验与 Pipeline]
  Pipeline --> Buffer[按上下文分段的有界 Buffer]
  Buffer --> Batch[严格 Collect 请求]
  Batch --> Transport[一次 best-effort 传输尝试]
  Transport --> Server[Tracera 或兼容服务端]
  Server --> Store[校验、存储与聚合]
  Store --> Admin[Admin 权威结果]
```

Browser 与 MiniApp SDK 终止于传输尝试。原生 SDK 在持久 Outbox 中保留同一事件契约，只删除严格 Receipt 确认的 ID；这个可靠性例外由运行时固定，不能由应用配置。

## 可选插件流程

```mermaid
flowchart TD
  Core[Browser Core] -->|client.use| PageSpy[PageSpy 插件]
  Core -->|client.use| Recording[录屏插件]
  PageSpy -->|通过 Collect 发送有界 Signal| Control[Tracera Control]
  Control -->|用户同意与一次性 Ticket| Relay[PageSpy WebSocket Relay]
  Recording -->|仅已接受错误| Ticket[Artifact Ticket]
  Ticket --> Upload[有界 Upload]
  Upload --> Complete[Artifact Complete]
  Complete --> Reference[错误附件引用]
```

只有通过 `client.use()` 显式安装对应包后，这些实现才会导入或初始化。其侧链不能成为普通 Collect 事件的兜底 Transport。

## 审查规则

提出新选项时，先判断它表示客观客户端事实、必要可移植边界，还是 Tracera 服务端职责。只有前两者属于 SDK。公共定制止于 `beforeEvent`、有界 Attribute、不可变请求扩展与最终认证 Header。优先选择固定且有文档的协议，而不是第二套 Transport 抽象或让每个 Tracera 用户都必须理解的配置。
