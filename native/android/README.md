# Tracera Android SDK

`io.tracera:tracera-android` 是原生 Kotlin/Java SDK。初始化需要 `Application`、服务端 URL 与应用 Access Key。事件存入一个有界持久 Outbox，只有收到匹配的 V2 发送 Receipt 后才会删除。

```kotlin
dependencies {
    implementation("io.tracera:tracera-android:1.0.0")
}
```

```kotlin
val client = TraceraClient.start(
    application,
    TraceraOptions("https://tracera.example.com/api", "application-access-key"),
)
client.screenView("Orders")
client.captureEvent("checkout")
```

Activity 生命周期、网络状态、未捕获 Java/Kotlin 异常、原生 Signal 与 ANR 观察是相互独立的集成，默认开启。Activity Screen 会自动观察。Fragment 或 Compose 应用需要设置 `enableActivityScreenIntegration = false`，再安装与自身匹配的可选 UI 集成：

```kotlin
val fragments = TraceraFragmentIntegration.install(activity, client)

@Composable
fun Orders() {
    TraceraComposeScreen(client, "Orders")
}
```

可选 Fragment 与 Compose API 编译到同一个 AAR，但对应框架库仍是 compile-only；应用只需添加自身已经使用的 AndroidX 依赖。发布矩阵还会编译、压缩一个完全不含这些可选库的 Core-only Consumer。Fragment 集成应随宿主关闭。将 `TraceraOkHttpInterceptor` 加入应用的 OkHttp Client 可采集经过脱敏的请求事实。SDK 绝不读取请求/响应 Body、Cookie、Authorization Header、广告 ID 或永久硬件标识。

`CollectionOptions` 控制与 JS 运行时相同的采集类别、详情采样与忽略 HTTP URL 前缀。`beforeEvent`、不可变 `requestExtensions` 与最终请求 Header Resolver 均为可选。初始 User 与 Tag 可通过 `TraceraOptions` 提供；Java 使用同一套公共 Client 和 `@JvmOverloads` 入口。

原生 Outbox 默认每 10 秒，以及应用进入后台时 Flush。`batchMaxEvents`（1–200）与 `flushIntervalMs`（1–300 秒）是有界发送控制；一次显式 `flush()` 会遍历到期的采集时上下文，直至队列清空或达到 SDK 的 15 秒/200 批安全边界。`resetSession()` 会轮换 Session 身份，但不重写已排队事实。

默认生命周期集成上报首次受支持的“进程启动到 Activity Resume”时长。只有宿主拥有稳定的首帧或可交互观察点时才调用 `screenRender`。在应用构建中应用 `integrations/android/tracera-artifacts.gradle.kts`，可调用共享 CLI 处理 Mapping 与原生符号。

发布门禁使用 Android Gradle Plugin 8.9.1 与 8.7.3、Gradle 8.12/Kotlin 2.1.20 编译隔离 Consumer，包括一个 R8 Release 构建。这是维护的兼容矩阵，不代表支持未经测试的插件组合。
