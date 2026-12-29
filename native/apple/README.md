# Tracera Apple SDK

Swift Package Manager 与 CocoaPods 暴露同一个 `Tracera` 产品。默认接入只需要服务端 URL 与应用 Access Key。原生发送使用 V2 持久 Receipt 契约与磁盘有界 Outbox。

受支持的最低部署目标是 iOS 15。应用生命周期、网络状态、Signal/Exception Crash 采集与主线程 Hang 观察是默认启用的独立集成；`TraceraOptions` 可以分别关闭它们，而不改变公共 Client 或发送链路。网络 Transport 与采集时上下文一同冻结，Monitor 由 `close()` 取消。

Swift Package Manager（消费离线交付包解压后的本地目录）：

```swift
.package(path: "./tracera-sdk-ios-1.0.0")
```

CocoaPods（消费离线交付包解压后的本地目录）：

```ruby
pod "Tracera", :path => "./tracera-sdk-ios-1.0.0"
```

```swift
import Tracera

let client = try TraceraClient(options: .init(
    serverURL: URL(string: "https://tracera.example.com/api")!,
    authentication: .tracera(accessKey: "application-access-key")
))
client.screenView("Orders")
client.captureEvent(name: "checkout")
```

需要 URLSession 请求遥测时使用 `TraceraURLSession`。它保留原始结果，只采集经过脱敏的 URL、Method、Status、Duration 与响应大小。Crash Record 由 C Signal-safe Handler 写入，只在下一次安全启动时转换成 V2 事件。

`TraceraCollectionOptions` 控制与 JS 运行时相同的四类采集、详情采样与忽略 HTTP URL 前缀。`beforeEvent`、不可变 `requestExtensions` 与最终请求 Header Resolver 均为可选；Identity 与持久发送字段不可重写。初始 User 与 Tag 可通过 `TraceraOptions` 提供，也可通过 Client 修改。

原生 Outbox 默认每 10 秒，以及应用进入后台时 Flush。`batchMaxEvents`（1–200）与 `flushIntervalMs`（1–300 秒）是有界发送控制；一次显式 `flush()` 会遍历到期的采集时上下文，直至队列清空或达到 SDK 的 15 秒/200 批安全边界。`resetSession()` 会轮换 Session 身份，但保留已经按旧 Session 排队的事实。

只有宿主拥有稳定观察点时才调用 `screenView`、`screenRender` 或 `appStartPerformance`。SDK 不会凭空构造首帧或交互里程碑。dSYM 调试符号通过 `tools/upload-debug-artifacts.sh`（开源仓源码路径为 `integrations/apple/upload-debug-artifacts.sh`）在 Xcode Build Phase 调用共享 `tracera-artifacts` CLI 上传，并仅从环境变量 `TRACERA_SYMBOL_KEY`（项目级符号上传密钥 `sym_...`）读取认证凭据，严禁与前端采集 `accessKey`（`pk_...`）混用。
