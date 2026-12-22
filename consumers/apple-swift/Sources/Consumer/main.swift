import Foundation
import Tracera

let client = try TraceraClient(options: TraceraOptions(
    serverURL: URL(string: "https://collector.invalid/api")!,
    authentication: .tracera(accessKey: "compile-only-key"),
    enableCrashIntegration: false,
    enableHangIntegration: false
))
_ = client.captureEvent(name: "consumer_compiles")
await client.close()
