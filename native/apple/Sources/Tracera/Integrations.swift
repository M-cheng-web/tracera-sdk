#if SWIFT_PACKAGE
import CTraceraCrash
#endif
import Foundation
#if canImport(Darwin)
import Darwin
#endif
#if canImport(FoundationNetworking)
#if SWIFT_PACKAGE
import CTraceraCrash
#endif
import FoundationNetworking
#endif
#if canImport(UIKit)
import UIKit
#endif
#if canImport(Network)
import Network
#endif

enum TraceraProcessStart {
    static let maxTrustworthyColdStartMs: Int64 = 60_000

    static func processStartTimeMs() -> Int64? {
        #if canImport(Darwin)
        var info = kinfo_proc()
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        var size = MemoryLayout<kinfo_proc>.stride
        let status = sysctl(&mib, UInt32(mib.count), &info, &size, nil, 0)
        guard status == 0 else { return nil }
        let start = info.kp_proc.p_starttime
        guard start.tv_sec > 0 else { return nil }
        return Int64(start.tv_sec) * 1_000 + Int64(start.tv_usec) / 1_000
        #else
        return nil
        #endif
    }

    static func isPrewarmed(environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
        environment["ActivePrewarm"] == "1"
    }

    /// Computes cold-start duration from process creation time while filtering
    /// iOS prewarmed processes (`ActivePrewarm=1`) and background-spawned launches (> 60s).
    static func coldStartDurationMs(
        nowMs: Int64 = TraceraClock.now,
        processStartMs: Int64? = processStartTimeMs(),
        isPrewarmed: Bool = isPrewarmed()
    ) -> Int64? {
        guard !isPrewarmed, let processStartMs else { return nil }
        let duration = nowMs - processStartMs
        guard duration >= 1, duration <= maxTrustworthyColdStartMs else { return nil }
        return duration
    }
}

enum TraceraLifecycleIntegration {
    static func start(client: TraceraClient) -> (() -> Void)? {
        #if canImport(UIKit)
        let center = NotificationCenter.default
        let stateLock = NSLock()
        var hasActivated = false
        var warmStartedAt: Int64?
        let willEnterForeground = center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { _ in
            stateLock.withLock { warmStartedAt = TraceraClock.now }
        }
        let foreground = center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            let startPerformance: (kind: String, durationMs: Int64)? = stateLock.withLock {
                defer {
                    hasActivated = true
                    warmStartedAt = nil
                }
                if !hasActivated {
                    if let coldDuration = TraceraProcessStart.coldStartDurationMs() {
                        return ("cold", coldDuration)
                    }
                    return nil
                }
                guard let startedAt = warmStartedAt else { return nil }
                let warmDuration = TraceraClock.now - startedAt
                return warmDuration > 0 ? ("warm", warmDuration) : nil
            }
            if let startPerformance {
                _ = client.appStartPerformance(kind: startPerformance.kind, durationMs: startPerformance.durationMs)
            }
            _ = client.appForeground()
        }
        let background = center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            _ = client.appBackground()
            Task { await client.flush() }
        }
        return {
            center.removeObserver(background)
            center.removeObserver(foreground)
            center.removeObserver(willEnterForeground)
        }
        #else
        return nil
        #endif
    }
}

enum TraceraNetworkStatusIntegration {
    static func start(client: TraceraClient) -> (() -> Void)? {
        #if canImport(Network)
        let monitor = NWPathMonitor()
        let queue = DispatchQueue(label: "io.tracera.network-status", qos: .utility)
        let lock = NSLock()
        var active = true
        monitor.pathUpdateHandler = { path in
            guard lock.withLock({ active }) else { return }
            let value: String
            if path.status != .satisfied { value = "none" }
            else if path.usesInterfaceType(.wifi) { value = "wifi" }
            else if path.usesInterfaceType(.cellular) { value = "cellular" }
            else if path.usesInterfaceType(.wiredEthernet) { value = "ethernet" }
            else if path.usesInterfaceType(.loopback) { value = "loopback" }
            else { value = "other" }
            client.updateNetworkType(value)
        }
        monitor.start(queue: queue)
        return {
            lock.withLock { active = false }
            monitor.pathUpdateHandler = nil
            monitor.cancel()
        }
        #else
        return nil
        #endif
    }
}

public struct TraceraHangSnapshot: Sendable {
    public let durationMs: Int64
    public let stack: String
    public let frames: [[String: TraceraJSONValue]]
}

public final class TraceraHangMonitor: @unchecked Sendable {
    private let lock = NSLock()
    private let callback: @Sendable (TraceraHangSnapshot) -> Void
    private let thresholdMs: Int64
    private let minimumIntervalMs: Int64
    private let uptime: @Sendable () -> Int64
    private let queue = DispatchQueue(label: "io.tracera.hang-monitor", qos: .utility)
    private var timer: DispatchSourceTimer?
    private var generation: UInt64 = 0
    private var lastAcknowledged: UInt64 = 0
    private var lastReportedAt: Int64?
    private var paused = false
    private var observers: [NSObjectProtocol] = []

    public init(thresholdMs: Int64 = 2_000, minimumIntervalMs: Int64 = 60_000, callback: @escaping @Sendable (Int64, String) -> Void) {
        self.thresholdMs = max(1_000, thresholdMs)
        self.minimumIntervalMs = max(10_000, minimumIntervalMs)
        uptime = { TraceraClock.uptime }
        self.callback = { snapshot in
            callback(snapshot.durationMs, snapshot.stack)
        }
    }

    init(thresholdMs: Int64 = 2_000, minimumIntervalMs: Int64 = 60_000, uptime: @escaping @Sendable () -> Int64 = { TraceraClock.uptime }, snapshotCallback: @escaping @Sendable (TraceraHangSnapshot) -> Void) {
        self.thresholdMs = max(1_000, thresholdMs)
        self.minimumIntervalMs = max(10_000, minimumIntervalMs)
        self.uptime = uptime
        self.callback = snapshotCallback
    }

    public func start() {
        DispatchQueue.main.async {
            tracera_crash_register_main_thread()
        }
        lock.withLock {
            guard timer == nil else { return }
            #if canImport(UIKit)
            let center = NotificationCenter.default
            let bgObserver = center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                self?.pause()
            }
            let fgObserver = center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.resume()
            }
            observers = [bgObserver, fgObserver]
            #endif
            let source = DispatchSource.makeTimerSource(queue: queue)
            source.schedule(deadline: .now() + .milliseconds(500), repeating: .milliseconds(500), leeway: .milliseconds(100))
            source.setEventHandler { [weak self] in self?.tick() }
            timer = source
            source.resume()
        }
    }

    public func pause() {
        lock.withLock {
            paused = true
            generation &+= 1
            lastAcknowledged = generation
        }
    }

    public func resume() {
        DispatchQueue.main.async {
            tracera_crash_register_main_thread()
        }
        lock.withLock {
            paused = false
            generation &+= 1
            lastAcknowledged = generation
        }
    }

    public func stop() {
        let toRemove: [NSObjectProtocol] = lock.withLock {
            timer?.setEventHandler {}
            timer?.cancel()
            timer = nil
            let current = observers
            observers.removeAll()
            return current
        }
        #if canImport(UIKit)
        let center = NotificationCenter.default
        for observer in toRemove { center.removeObserver(observer) }
        #else
        _ = toRemove
        #endif
    }

    private func tick() {
        let sample: (UInt64, Int64)? = lock.withLock {
            guard !paused, timer != nil else { return nil }
            generation &+= 1
            return (generation, uptime())
        }
        guard let sample else { return }
        DispatchQueue.main.async { [weak self] in
            tracera_crash_register_main_thread()
            self?.lock.withLock { self?.lastAcknowledged = sample.0 }
        }
        queue.asyncAfter(deadline: .now() + .milliseconds(Int(thresholdMs))) { [weak self] in
            guard let self else { return }
            guard tracera_is_debugger_attached() == 0 else { return }
            let now = self.uptime()
            guard Self.isTrustworthy(elapsedMs: now - sample.1, thresholdMs: self.thresholdMs) else { return }
            let shouldReport = self.lock.withLock { () -> Bool in
                guard !self.paused, self.timer != nil, self.lastAcknowledged < sample.0, self.lastReportedAt.map({ now - $0 >= self.minimumIntervalMs }) ?? true else { return false }
                self.lastReportedAt = now
                return true
            }
            if shouldReport {
                let (frames, summary) = Self.captureMainThreadFrames()
                callback(TraceraHangSnapshot(
                    durationMs: max(thresholdMs, now - sample.1),
                    stack: summary,
                    frames: frames
                ))
            }
        }
    }

    /// A check that itself ran much too late was suspended along with the main thread, so it proves nothing.
    static func isTrustworthy(elapsedMs: Int64, thresholdMs: Int64) -> Bool {
        elapsedMs >= 0 && elapsedMs < thresholdMs + 1_000
    }

    private static func captureMainThreadFrames() -> ([[String: TraceraJSONValue]], String) {
        var rawStack = tracera_hang_stack()
        guard tracera_capture_main_thread_stack(&rawStack) == 0, rawStack.frame_count > 0 else {
            return ([], "Main thread did not acknowledge the watchdog probe")
        }
        var frames: [[String: TraceraJSONValue]] = []
        var lines: [String] = []
        let count = min(Int(rawStack.frame_count), Int(TRACERA_CRASH_MAX_FRAMES))
        withUnsafePointer(to: &rawStack.frame_addresses) { rawPtr in
            rawPtr.withMemoryRebound(to: UInt64.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES)) { rawAddrs in
                withUnsafePointer(to: &rawStack.frame_canonical_addresses) { canonPtr in
                    canonPtr.withMemoryRebound(to: UInt64.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES)) { canonAddrs in
                        withUnsafePointer(to: &rawStack.frame_image_ids) { idsPtr in
                            idsPtr.withMemoryRebound(to: CChar.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES) * 40) { idsBase in
                                for index in 0 ..< count {
                                    // Pair runtime PC (rawAddrs) with initialBinaryImages[].loadAddress
                                    // so hang stacks match ASLR-slid image load addresses without double-subtraction.
                                    let address = rawAddrs[index] != 0 ? rawAddrs[index] : canonAddrs[index]
                                    guard address != 0 else { continue }
                                    let hex = "0x\(String(address, radix: 16))"
                                    var frame: [String: TraceraJSONValue] = ["instructionAddress": .string(hex)]
                                    let imageId = String(cString: idsBase.advanced(by: index * 40))
                                    if !imageId.isEmpty {
                                        frame["imageId"] = .string(imageId)
                                        lines.append("#\(index) \(hex) [\(imageId)]")
                                    } else {
                                        lines.append("#\(index) \(hex)")
                                    }
                                    frames.append(frame)
                                }
                            }
                        }
                    }
                }
            }
        }
        let summary = lines.isEmpty
            ? "Main thread did not acknowledge the watchdog probe"
            : lines.joined(separator: "\n")
        return (frames, summary)
    }
}

public final class TraceraURLSession: @unchecked Sendable {
    private let client: TraceraClient
    private let session: URLSession
    private let ownsSession: Bool

    public init(client: TraceraClient, configuration: URLSessionConfiguration = .default) {
        self.client = client
        session = URLSession(configuration: configuration)
        ownsSession = true
    }

    /// Wraps an existing host `URLSession` (for example `URLSession.shared` or a custom
    /// pinned/pooled session) without taking ownership of its lifecycle.
    public init(client: TraceraClient, session: URLSession) {
        self.client = client
        self.session = session
        ownsSession = false
    }

    public func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        let span = beginSpan(for: request)
        do {
            let (data, response) = try await session.data(for: request)
            finishSpan(span, request: request, response: response, responseSize: data.count)
            return (data, response)
        } catch {
            failSpan(span, request: request, error: error)
            throw error
        }
    }

    #if !canImport(FoundationNetworking)
    public func data(
        for request: URLRequest,
        delegate: (any URLSessionTaskDelegate)?
    ) async throws -> (Data, URLResponse) {
        let span = beginSpan(for: request)
        do {
            let (data, response) = try await session.data(for: request, delegate: delegate)
            finishSpan(span, request: request, response: response, responseSize: data.count)
            return (data, response)
        } catch {
            failSpan(span, request: request, error: error)
            throw error
        }
    }

    public func upload(
        for request: URLRequest,
        from bodyData: Data,
        delegate: (any URLSessionTaskDelegate)? = nil
    ) async throws -> (Data, URLResponse) {
        let span = beginSpan(for: request)
        do {
            let (data, response) = try await session.upload(for: request, from: bodyData, delegate: delegate)
            finishSpan(span, request: request, response: response, responseSize: data.count)
            return (data, response)
        } catch {
            failSpan(span, request: request, error: error)
            throw error
        }
    }

    public func upload(
        for request: URLRequest,
        fromFile fileURL: URL,
        delegate: (any URLSessionTaskDelegate)? = nil
    ) async throws -> (Data, URLResponse) {
        let span = beginSpan(for: request)
        do {
            let (data, response) = try await session.upload(for: request, fromFile: fileURL, delegate: delegate)
            finishSpan(span, request: request, response: response, responseSize: data.count)
            return (data, response)
        } catch {
            failSpan(span, request: request, error: error)
            throw error
        }
    }

    /// Streams response bytes (e.g. SSE / chunked AI responses) without buffering or mutating the stream.
    /// Records the HTTP fact once response headers arrive (status, TTFB duration, and correlation headers).
    public func bytes(
        for request: URLRequest,
        delegate: (any URLSessionTaskDelegate)? = nil
    ) async throws -> (URLSession.AsyncBytes, URLResponse) {
        let span = beginSpan(for: request)
        do {
            let (bytes, response) = try await session.bytes(for: request, delegate: delegate)
            let expectedLength = response.expectedContentLength
            let responseSize: Int? = expectedLength >= 0 && expectedLength <= Int64(Int.max)
                ? Int(expectedLength)
                : nil
            finishSpan(span, request: request, response: response, responseSize: responseSize)
            return (bytes, response)
        } catch {
            failSpan(span, request: request, error: error)
            throw error
        }
    }
    #endif

    /// Invalidates the underlying `URLSession` only when this wrapper created it.
    /// Host-provided sessions passed to `init(client:session:)` remain owned by the caller.
    public func invalidateAndCancel() {
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    private func beginSpan(for request: URLRequest) -> TraceraNetworkSpan? {
        request.url.flatMap { client.beginHTTPRequest(url: $0, method: request.httpMethod ?? "GET") }
    }

    private func finishSpan(
        _ span: TraceraNetworkSpan?,
        request: URLRequest,
        response: URLResponse,
        responseSize: Int?
    ) {
        guard let span else { return }
        let http = response as? HTTPURLResponse
        let correlationRequestId = http?.value(forHTTPHeaderField: "x-request-id") ?? request.value(forHTTPHeaderField: "x-request-id")
        let correlationTraceparent = http?.value(forHTTPHeaderField: "traceparent") ?? http?.value(forHTTPHeaderField: "traceresponse") ?? request.value(forHTTPHeaderField: "traceparent")
        _ = client.finishHTTPRequest(
            span,
            status: http?.statusCode,
            responseSize: responseSize,
            responseRequestId: correlationRequestId,
            responseTraceparent: correlationTraceparent
        )
    }

    private func failSpan(_ span: TraceraNetworkSpan?, request: URLRequest, error: Error) {
        guard let span else { return }
        let state: String
        if error is CancellationError { state = "aborted" }
        else if let urlError = error as? URLError, urlError.code == .timedOut { state = "timeout" }
        else if let urlError = error as? URLError, urlError.code == .cancelled { state = "aborted" }
        else { state = "network_error" }
        _ = client.finishHTTPRequest(
            span,
            status: nil,
            transportState: state,
            responseRequestId: request.value(forHTTPHeaderField: "x-request-id"),
            responseTraceparent: request.value(forHTTPHeaderField: "traceparent")
        )
    }
}

private extension NSLock {
    func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock()
        defer { unlock() }
        return try body()
    }
}
