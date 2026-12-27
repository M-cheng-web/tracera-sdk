import Darwin
import Foundation
import Tracera
import UIKit

@_optimize(none)
@inline(never)
func triggerFatalCrashSite(_ markerCode: Int32) -> Never {
    let volatileCode = markerCode &+ 7
    if volatileCode != 0 {
        abort()
    }
    abort()
}

@_optimize(none)
@inline(never)
func triggerLiveNativeAbort(_ markerCode: Int32) -> Never {
    triggerFatalCrashSite(markerCode &+ 13)
}

@main
final class ProbeAppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let vc = UIViewController()
        vc.view.backgroundColor = .systemBackground
        window.rootViewController = vc
        window.makeKeyAndVisible()
        self.window = window

        Task {
            await self.runProbeFromEnvironment()
        }
        return true
    }

    private func writeResult(_ payload: [String: Any], to path: String) {
        guard !path.isEmpty else { return }
        let url = URL(fileURLWithPath: path)
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: url, options: .atomic)
        }
    }

    private func runProbeFromEnvironment() async {
        let env = ProcessInfo.processInfo.environment
        let mode = env["TRACERA_PROBE_MODE"] ?? "recover"
        let serverRaw = env["TRACERA_PROBE_SERVER_URL"] ?? ""
        let accessKey = env["TRACERA_PROBE_ACCESS_KEY"] ?? ""
        let marker = env["TRACERA_PROBE_MARKER"] ?? "ios-live-probe"
        let resultPath = env["TRACERA_PROBE_RESULT_PATH"] ?? ""
        let docsDir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        let outboxDir = env["TRACERA_PROBE_OUTBOX_DIR"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0, isDirectory: true) }
            ?? docsDir.appendingPathComponent("tracera-probe-outbox", isDirectory: true)

        guard let serverURL = URL(string: serverRaw), !serverRaw.isEmpty, !accessKey.isEmpty else {
            writeResult([
                "ok": false,
                "mode": mode,
                "error": "MISSING_PROBE_ENV",
            ], to: resultPath)
            exit(2)
        }

        do {
            try FileManager.default.createDirectory(at: outboxDir, withIntermediateDirectories: true)
            let build = TraceraBuildIdentity(
                applicationId: "io.tracera.ios.liveprobe",
                applicationVersion: "1.0.0",
                buildNumber: "100"
            )
            // Snapshot pending-crash.bin BEFORE initializing TraceraClient (whose async crash recovery immediately consumes and deletes the file)
            let pendingCrashURL = outboxDir.appendingPathComponent("pending-crash.bin")
            let pendingSizeBefore = (try? FileManager.default.attributesOfItem(atPath: pendingCrashURL.path)[.size] as? NSNumber)?.intValue ?? 0
            let client = try TraceraClient(
                options: TraceraOptions(
                    serverURL: serverURL,
                    authentication: .tracera(accessKey: accessKey),
                    environment: "development",
                    appVersion: "1.0.0",
                    framework: "ios-live-probe",
                    build: build,
                    outboxDirectory: outboxDir,
                    batchMaxEvents: 50,
                    flushIntervalMs: 2_000,
                    enableLifecycleIntegration: true,
                    enableNetworkStatusIntegration: true,
                    enableCrashIntegration: true,
                    enableHangIntegration: false
                )
            )

            if mode == "normal_then_crash" {
                _ = client.appStartPerformance(kind: "cold", durationMs: 312)
                _ = client.screenView("ProbeHome", name: "iOS 活体探针首页")
                _ = client.screenRender("ProbeHome", durationMs: 148, milestone: "first_frame")
                client.setUser(id: "ios-probe-user-\(marker)", name: "iOS Probe User")
                client.addBreadcrumb(category: "custom", message: "ios_live_probe_\(marker)")
                _ = client.captureEvent(name: "ios_live_probe", data: [
                    "marker": TraceraJSONValue.string(marker),
                    "phase": TraceraJSONValue.string("normal_then_crash"),
                ])

                // Real HTTP request via TraceraURLSession carrying traceparent + x-request-id
                // Use a dedicated non-collector business URL so the SDK's collector self-exclusion guard records it!
                let businessUrlRaw = env["TRACERA_PROBE_BUSINESS_URL"] ?? ""
                let targetURL = URL(string: !businessUrlRaw.isEmpty
                    ? businessUrlRaw
                    : "\(serverRaw.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/healthz")!
                var httpReq = URLRequest(url: targetURL)
                httpReq.httpMethod = "GET"
                let probeTraceId = "4bf92f3577b34da6a3ce929d0e0e4736"
                httpReq.setValue("00-\(probeTraceId)-00f067aa0ba902b7-01", forHTTPHeaderField: "traceparent")
                httpReq.setValue("ios-probe-req-\(marker)", forHTTPHeaderField: "x-request-id")
                let urlSession = TraceraURLSession(client: client)
                let (_, httpResp) = try await urlSession.data(for: httpReq)
                let httpStatus = (httpResp as? HTTPURLResponse)?.statusCode ?? 0
                // Also trigger a deterministic 500 HTTP failure so failure telemetry is verified live
                if let failURL = URL(string: targetURL.absoluteString.replacingOccurrences(of: "/business/checkout", with: "/business/error")),
                   failURL != targetURL {
                    var failReq = URLRequest(url: failURL)
                    failReq.httpMethod = "GET"
                    failReq.setValue("00-\(probeTraceId)-00f067aa0ba902b8-01", forHTTPHeaderField: "traceparent")
                    failReq.setValue("ios-probe-fail-\(marker)", forHTTPHeaderField: "x-request-id")
                    _ = try? await urlSession.data(for: failReq)
                }
                urlSession.invalidateAndCancel()

                _ = client.capture(error: NSError(
                    domain: "io.tracera.ios.liveprobe",
                    code: 5001,
                    userInfo: [NSLocalizedDescriptionKey: "TRACERA_IOS_HANDLED_ERROR_\(marker)"]
                ))
                _ = client.screenEnd(reason: "navigation")

                // Flush ensures SQLite WAL events are delivered AND crash-sidecar.json is synced before SIGABRT
                await client.flush()
                try await Task.sleep(nanoseconds: 250_000_000)

                let diagnostics = client.diagnosticSnapshot().map { ["code": $0.code, "count": $0.count] }
                writeResult([
                    "ok": true,
                    "mode": mode,
                    "marker": marker,
                    "httpStatus": httpStatus,
                    "outboxDir": outboxDir.path,
                    "diagnostics": diagnostics,
                ], to: resultPath)

                // Give file write a brief tick, then trigger real SIGABRT caught by KSCrash
                try await Task.sleep(nanoseconds: 150_000_000)
                triggerLiveNativeAbort(42)
            } else {
                // Recovery phase: wait for scheduleCrashRecovery + flush pending native_crash to collector
                try await Task.sleep(nanoseconds: 600_000_000)
                await client.flush()
                try await Task.sleep(nanoseconds: 400_000_000)
                await client.flush()
                let pendingSizeAfter = (try? FileManager.default.attributesOfItem(atPath: pendingCrashURL.path)[.size] as? NSNumber)?.intValue ?? 0
                let diagnostics = client.diagnosticSnapshot().map {
                    ["code": $0.code, "count": $0.count, "lastMessage": $0.lastMessage ?? ""]
                }
                client.clearUser()
                await client.close()

                writeResult([
                    "ok": true,
                    "mode": mode,
                    "marker": marker,
                    "pendingCrashBeforeRecovery": pendingSizeBefore > 0,
                    "pendingCrashAfterRecovery": pendingSizeAfter > 0,
                    "pendingCrashBytesBefore": pendingSizeBefore,
                    "pendingCrashBytesAfter": pendingSizeAfter,
                    "outboxDir": outboxDir.path,
                    "diagnostics": diagnostics,
                ], to: resultPath)
                exit(0)
            }
        } catch {
            writeResult([
                "ok": false,
                "mode": mode,
                "error": String(describing: error),
            ], to: resultPath)
            exit(1)
        }
    }
}
