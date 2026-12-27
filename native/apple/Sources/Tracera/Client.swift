#if SWIFT_PACKAGE
import CTraceraCrash
#endif
import CryptoKit
import Foundation
#if canImport(Darwin)
import Darwin
#endif
#if canImport(UIKit)
import UIKit
#endif

public let TRACERA_APPLE_SDK_VERSION = "1.0.0"

public enum TraceraAuthentication: Sendable {
    case tracera(accessKey: String)
    case custom
}

public struct TraceraBreadcrumb: Codable, Sendable, Equatable {
    public let timestamp: Int64
    public let category: String
    public let message: String
    public let level: String?
    public let data: [String: TraceraJSONValue]?

    public init(timestamp: Int64 = TraceraClock.now, category: String, message: String, level: String? = nil, data: [String: TraceraJSONValue]? = nil) {
        self.timestamp = timestamp
        self.category = category
        self.message = message.traceraPrefix(300)
        self.level = level
        self.data = data
    }

    func toJSONValue() -> TraceraJSONValue {
        var obj: [String: TraceraJSONValue] = [
            "timestamp": .number(Double(timestamp)),
            "category": .string(category),
            "message": .string(message),
        ]
        if let level { obj["level"] = .string(level) }
        if let data, !data.isEmpty { obj["data"] = .object(data) }
        return .object(obj)
    }
}

public struct TraceraCollectionOptions: Sendable {
    public let basePerformanceEnabled: Bool?
    public let networkEnabled: Bool?
    public let errorEnabled: Bool?
    public let behaviorCustomEnabled: Bool?
    public let detailSessionSampleRate: Double?
    public let ignoredPageURLPrefixes: [String]?
    public let ignoredHTTPURLPrefixes: [URL]?
    public let ignoredErrorPatterns: [String]?

    public init(basePerformanceEnabled: Bool? = nil, networkEnabled: Bool? = nil, errorEnabled: Bool? = nil, behaviorCustomEnabled: Bool? = nil, detailSessionSampleRate: Double? = nil, ignoredPageURLPrefixes: [String]? = nil, ignoredHTTPURLPrefixes: [URL]? = nil, ignoredErrorPatterns: [String]? = nil) {
        self.basePerformanceEnabled = basePerformanceEnabled
        self.networkEnabled = networkEnabled
        self.errorEnabled = errorEnabled
        self.behaviorCustomEnabled = behaviorCustomEnabled
        self.detailSessionSampleRate = detailSessionSampleRate
        self.ignoredPageURLPrefixes = ignoredPageURLPrefixes
        self.ignoredHTTPURLPrefixes = ignoredHTTPURLPrefixes
        self.ignoredErrorPatterns = ignoredErrorPatterns
    }
}

public struct TraceraRequestClassificationContext: Sendable {
    public let url: String
    public let method: String
    public let status: Int?
    public let transportState: String
    public let defaultOutcome: String
    public let requestId: String?
    public let traceId: String?
}

public struct TraceraRequestClassification: Sendable {
    public let outcome: String
    public let message: String?
    public let requestId: String?
    public let traceId: String?

    public init(outcome: String, message: String? = nil, requestId: String? = nil, traceId: String? = nil) {
        self.outcome = outcome
        self.message = message
        self.requestId = requestId
        self.traceId = traceId
    }
}

public struct TraceraOptions: Sendable {
    public let serverURL: URL
    public let authentication: TraceraAuthentication
    public let environment: String?
    public let appVersion: String?
    public let framework: String
    public let build: TraceraBuildIdentity?
    public let debugArtifactId: String?
    public let initialUserId: String?
    public let initialUserName: String?
    public let initialTags: [String: TraceraJSONValue]
    public let requestExtensions: [String: TraceraJSONValue]?
    public let collection: TraceraCollectionOptions
    public let outboxDirectory: URL?
    public let batchMaxEvents: Int
    public let flushIntervalMs: Int64
    public let sessionIdleTimeoutMs: Int64
    public let sessionScope: String?
    public let enableLifecycleIntegration: Bool
    public let enableNetworkStatusIntegration: Bool
    public let enableCrashIntegration: Bool
    public let enableHangIntegration: Bool
    public let initialOptOut: Bool
    public let beforeEvent: (@Sendable (TraceraEvent) -> TraceraEvent?)?
    public let checkRequest: (@Sendable (TraceraRequestClassificationContext) throws -> TraceraRequestClassification)?
    public let resolveRequestHeaders: (@Sendable ([String: String]) throws -> [String: String])?

    public init(
        serverURL: URL,
        authentication: TraceraAuthentication,
        environment: String? = nil,
        appVersion: String? = nil,
        framework: String = "apple-native",
        build: TraceraBuildIdentity? = nil,
        debugArtifactId: String? = nil,
        initialUserId: String? = nil,
        initialUserName: String? = nil,
        initialTags: [String: TraceraJSONValue] = [:],
        requestExtensions: [String: TraceraJSONValue]? = nil,
        collection: TraceraCollectionOptions = TraceraCollectionOptions(),
        outboxDirectory: URL? = nil,
        batchMaxEvents: Int = 100,
        flushIntervalMs: Int64 = 10_000,
        sessionIdleTimeoutMs: Int64 = 30 * 60_000,
        sessionScope: String? = nil,
        enableLifecycleIntegration: Bool = true,
        enableNetworkStatusIntegration: Bool = true,
        enableCrashIntegration: Bool = true,
        enableHangIntegration: Bool = true,
        initialOptOut: Bool = false,
        beforeEvent: (@Sendable (TraceraEvent) -> TraceraEvent?)? = nil,
        checkRequest: (@Sendable (TraceraRequestClassificationContext) throws -> TraceraRequestClassification)? = nil,
        resolveRequestHeaders: (@Sendable ([String: String]) throws -> [String: String])? = nil
    ) {
        self.serverURL = serverURL
        self.authentication = authentication
        self.environment = environment
        self.appVersion = appVersion
        self.framework = framework
        self.build = build
        self.debugArtifactId = debugArtifactId
        self.initialUserId = initialUserId
        self.initialUserName = initialUserName
        self.initialTags = initialTags
        self.requestExtensions = requestExtensions
        self.collection = collection
        self.outboxDirectory = outboxDirectory
        self.batchMaxEvents = batchMaxEvents
        self.flushIntervalMs = flushIntervalMs
        self.sessionIdleTimeoutMs = sessionIdleTimeoutMs
        self.sessionScope = sessionScope
        self.enableLifecycleIntegration = enableLifecycleIntegration
        self.enableNetworkStatusIntegration = enableNetworkStatusIntegration
        self.enableCrashIntegration = enableCrashIntegration
        self.enableHangIntegration = enableHangIntegration
        self.initialOptOut = initialOptOut
        self.beforeEvent = beforeEvent
        self.checkRequest = checkRequest
        self.resolveRequestHeaders = resolveRequestHeaders
    }
}

public struct TraceraDiagnostic: Sendable, Equatable {
    public let code: String
    public let count: Int
    public let lastMessage: String?
}

private struct TraceraViewState {
    let id: String
    let screenId: String
    let name: String
    let pageIdentity: TraceraPageIdentity?
    var visibleStartedAt: Int64?
    var visibleDurationMs: Int64
}

private struct TraceraEffectiveCollection {
    let basePerformanceEnabled: Bool
    let networkEnabled: Bool
    let errorEnabled: Bool
    let behaviorCustomEnabled: Bool
    let ignoredPageURLPrefixes: [String]
    let ignoredHTTPURLPrefixes: [String]
    let ignoredErrorPatterns: [String]
    let nextDetailSessionSampleRate: Double
    let state: TraceraCollectionPolicyState
}

private struct TraceraDeviceSnapshot {
    let type: String
    let model: String?
    let os: String
    let screenWidth: Int?
    let screenHeight: Int?
}

public struct TraceraNetworkSpan: Sendable {
    fileprivate let url: String
    fileprivate let method: String
    fileprivate let startedAt: Int64
    fileprivate let context: TraceraEventContext
    fileprivate let viewId: String?
    fileprivate let route: String?
    fileprivate let pageIdentity: TraceraPageIdentity?
}

private struct TraceraStoredSession: Codable {
    let id: String
    let startedAt: Int64
    let lastActivityAt: Int64
    let detailSessionSelected: Bool
    let detailSessionSampleRate: Double
}

struct TraceraCrashSidecar: Codable, Sendable, Equatable {
    let crashReportId: String
    let clientId: String
    let sessionId: String
    let userId: String?
    let userName: String?
    let appVersion: String?
    let environment: String?
    let networkType: String?
    let tags: [String: TraceraJSONValue]?
    let collectionPolicy: TraceraCollectionPolicyState?
    let build: TraceraBuildIdentity?
    let binaryImages: [TraceraNativeBinaryImage]?
}

public final class TraceraClient: @unchecked Sendable {
    private static let activeLock = NSLock()
    private static weak var activeClient: TraceraClient?
    private static var initializationInProgress = false
    private static let sessionAbsoluteTimeoutMs: Int64 = 12 * 60 * 60_000
    private static let sessionPersistThrottleMs: Int64 = 1_000

    static var currentActiveClient: TraceraClient? {
        activeLock.withLock { activeClient }
    }

    private let lock = NSLock()
    private let storageQueue = DispatchQueue(label: "io.tracera.storage", qos: .utility)
    private let breadcrumbQueue = DispatchQueue(label: "io.tracera.breadcrumbs", qos: .utility)
    private let options: TraceraOptions
    private let normalizedServerURL: URL
    private let outbox: TraceraOutbox
    private let transport: TraceraTransport
    private var clientId: String
    private let device: TraceraDeviceSnapshot
    private let storageRoot: URL
    private let crashSidecarFile: URL
    private let breadcrumbsFile: URL
    private let previousCrashSidecarFile: URL
    private let previousBreadcrumbsFile: URL
    private let pendingCrashFile: URL
    private let pendingExceptionFile: URL
    private let initialBinaryImages: [TraceraNativeBinaryImage]
    private let processBuild: TraceraBuildIdentity?
    private let crashHandlerLock = NSLock()
    private var crashHandlersInstalled = false
    private var crashRecoveryPending: Bool
    private var crashReportId = "crash-\(UUID().uuidString.lowercased())"
    private var sessionId = "session-\(UUID().uuidString.lowercased())"
    private var sessionStartedAt = TraceraClock.now
    private var lastActivityAt = TraceraClock.now
    private var lastSessionPersistAt: Int64 = 0
    private var sessionFile: URL?
    private var rotatingSession = false
    private var pendingUser: (id: String?, name: String?)?
    private var detailSessionSampleRate = 1.0
    private var detailSessionSelected = true
    private var userId: String?
    private var userName: String?
    private var tags: [String: TraceraJSONValue] = [:]
    private var view: TraceraViewState?
    private var networkType: String?
    private var diagnostics: [String: (count: Int, message: String?)] = [:]
    private var closed = false
    private var optedOut = false
    private var breadcrumbs: [TraceraBreadcrumb] = []
    private var errorRateWindowByKey: [String: [Int64]] = [:]
    private var errorRateGlobalWindow: [Int64] = []
    private var flushing = false
    private var delivery: Task<TraceraDurableCollectSuccess, Error>?
    private var retryNotBefore: Int64 = 0
    private var flushWaiters: [CheckedContinuation<Void, Never>] = []
    private var cleanups: [() -> Void] = []
    private var hangMonitor: TraceraHangMonitor?
    private var flushTimer: DispatchSourceTimer?
    private let localLocks: Int
    private let localIgnoredPageURLPrefixes: [String]
    private let localIgnoredHTTPURLPrefixes: [String]
    private let localIgnoredErrorPatterns: [String]
    private var remoteCollectionPolicy: TraceraRemoteCollectionPolicy?

    public convenience init(options: TraceraOptions) throws {
        try self.init(options: options, transport: nil)
    }

    init(options: TraceraOptions, transport: TraceraTransport?) throws {
        guard let canonicalServerURL = Self.normalizeServerURL(options.serverURL) else {
            throw TraceraProtocolError.invalid("serverURL")
        }
        normalizedServerURL = canonicalServerURL
        if case let .tracera(accessKey) = options.authentication {
            guard accessKey.isTraceraTrimmed,
                  !accessKey.isEmpty,
                  accessKey.traceraLength <= 256,
                  !accessKey.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else {
                throw TraceraProtocolError.invalid("accessKey")
            }
        }
        let sampleRate = options.collection.detailSessionSampleRate ?? 1
        guard sampleRate.isFinite, (0 ... 1).contains(sampleRate) else { throw TraceraProtocolError.invalid("collection.detailSessionSampleRate") }
        guard (1 ... 200).contains(options.batchMaxEvents) else { throw TraceraProtocolError.invalid("batchMaxEvents") }
        guard (1_000 ... 300_000).contains(options.flushIntervalMs) else { throw TraceraProtocolError.invalid("flushIntervalMs") }
        guard (60_000 ... 24 * 60 * 60_000).contains(options.sessionIdleTimeoutMs) else { throw TraceraProtocolError.invalid("sessionIdleTimeoutMs") }
        guard options.sessionScope == nil || Self.validIdentityText(options.sessionScope!, maximum: 200) else { throw TraceraProtocolError.invalid("sessionScope") }
        let pagePrefixes = options.collection.ignoredPageURLPrefixes ?? []
        guard pagePrefixes.count <= 64, pagePrefixes.allSatisfy({ Self.validIdentityText($0, maximum: 2_000) }) else { throw TraceraProtocolError.invalid("collection.ignoredPageURLPrefixes") }
        let prefixes = options.collection.ignoredHTTPURLPrefixes ?? []
        guard prefixes.count <= 64, prefixes.allSatisfy({ Self.sanitize(url: $0) != nil }) else { throw TraceraProtocolError.invalid("collection.ignoredHTTPURLPrefixes") }
        var locks = 0
        if options.collection.basePerformanceEnabled != nil { locks |= 1 << 0 }
        if options.collection.networkEnabled != nil { locks |= 1 << 1 }
        if options.collection.errorEnabled != nil { locks |= 1 << 2 }
        if options.collection.behaviorCustomEnabled != nil { locks |= 1 << 3 }
        if options.collection.detailSessionSampleRate != nil { locks |= 1 << 4 }
        if options.collection.ignoredPageURLPrefixes != nil { locks |= 1 << 5 }
        if options.collection.ignoredHTTPURLPrefixes != nil { locks |= 1 << 6 }
        if options.collection.ignoredErrorPatterns != nil { locks |= 1 << 10 }
        localLocks = locks
        localIgnoredPageURLPrefixes = pagePrefixes.sorted()
        localIgnoredHTTPURLPrefixes = prefixes.compactMap(Self.sanitize).sorted()
        localIgnoredErrorPatterns = (options.collection.ignoredErrorPatterns ?? []).prefix(64).map { $0.traceraPrefix(200) }
        try Self.activeLock.withLock {
            guard Self.activeClient == nil, !Self.initializationInProgress else {
                throw TraceraProtocolError.invalid("activeClient")
            }
            Self.initializationInProgress = true
        }
        var registrationCompleted = false
        defer {
            if !registrationCompleted {
                Self.activeLock.withLock { Self.initializationInProgress = false }
            }
        }
        self.options = options
        optedOut = options.initialOptOut
        crashRecoveryPending = options.enableCrashIntegration
        device = Self.deviceSnapshot()
        let root = try options.outboxDirectory ?? Self.defaultOutboxDirectory()
        storageRoot = root
        crashSidecarFile = root.appendingPathComponent("crash-sidecar.json")
        breadcrumbsFile = root.appendingPathComponent("breadcrumbs.json")
        previousCrashSidecarFile = root.appendingPathComponent("previous-crash-sidecar.json")
        previousBreadcrumbsFile = root.appendingPathComponent("previous-breadcrumbs.json")
        pendingCrashFile = root.appendingPathComponent("pending-crash.bin")
        pendingExceptionFile = root.appendingPathComponent("pending-exception.bin")
        let images = Self.collectBinaryImages()
        initialBinaryImages = images
        processBuild = Self.resolveBuild(options: options, images: images)
        try Self.protectStorageDirectory(root)
        outbox = try TraceraOutbox(directory: root.appendingPathComponent("outbox", isDirectory: true))
        clientId = options.initialOptOut ? "client-\(UUID().uuidString.lowercased())" : try Self.loadClientId(directory: root)
        if let transport {
            self.transport = transport
        } else {
            let accessKey: String?
            if case let .tracera(value) = options.authentication { accessKey = value } else { accessKey = nil }
            self.transport = TraceraURLSessionTransport(
                serverURL: canonicalServerURL,
                accessKey: accessKey,
                customHeaders: options.resolveRequestHeaders ?? { $0 }
            )
        }
        userId = options.initialUserId?.isEmpty == true ? nil : options.initialUserId
        userName = userId == nil ? nil : options.initialUserName
        tags = options.initialTags
        detailSessionSampleRate = options.collection.detailSessionSampleRate ?? 1
        detailSessionSelected = Self.selectDetailSession(
            sessionId: sessionId,
            sampleRate: detailSessionSampleRate
        )
        let sessionScope = options.sessionScope ?? "\(canonicalServerURL.absoluteString)\u{0}default"
        sessionFile = root.appendingPathComponent(
            "session-\(Self.sessionStorageKey(scope: sessionScope)).json"
        )
        let sessionNow = TraceraClock.now
        if !options.initialOptOut,
           let stored = Self.loadStoredSession(
            file: sessionFile!,
            idleTimeoutMs: options.sessionIdleTimeoutMs,
            now: sessionNow
        ) {
            sessionId = stored.id
            sessionStartedAt = stored.startedAt
            lastActivityAt = stored.lastActivityAt
            detailSessionSelected = stored.detailSessionSelected
            detailSessionSampleRate = stored.detailSessionSampleRate
        } else {
            sessionStartedAt = sessionNow
            lastActivityAt = sessionNow
        }
        if !options.initialOptOut {
            persistSessionLocked(now: sessionNow, force: true)
        }
        try validateInitialConfiguration()
        Self.activeLock.withLock {
            Self.activeClient = self
            Self.initializationInProgress = false
        }
        registrationCompleted = true

        tracera_crash_set_report_id(crashReportId)
        if options.enableCrashIntegration {
            // Before anything in this run can overwrite the evidence of the previous one.
            setAsidePreviousRun()
            updateCrashHandlers()
            cleanups.append { [weak self] in self?.updateCrashHandlers() }
        }
        if !options.initialOptOut {
            scheduleCrashRecovery()
            schedulePersistBreadcrumbs([])
            schedulePersistCrashSidecar()
        }

        if options.enableLifecycleIntegration {
            if let cleanup = TraceraLifecycleIntegration.start(client: self) {
                cleanups.append(cleanup)
            }
        }
        if options.enableNetworkStatusIntegration {
            if let cleanup = TraceraNetworkStatusIntegration.start(client: self) {
                cleanups.append(cleanup)
            }
        }

        if options.enableHangIntegration {
            let monitor = TraceraHangMonitor(snapshotCallback: { [weak self] snapshot in
                self?.captureNativeFailure(
                    name: "app_hang",
                    errorName: "MainThreadHang",
                    message: "Main thread unresponsive",
                    mechanism: "main_thread_watchdog",
                    stack: snapshot.stack,
                    frames: snapshot.frames,
                    durationMs: snapshot.durationMs
                )
            })
            hangMonitor = monitor
            monitor.start()
            cleanups.append { monitor.stop() }
        }
        if !options.initialOptOut {
            _ = appStart(kind: "cold")
        }
        startFlushTimer()
    }

    @discardableResult
    public func captureEvent(name: String, data: [String: TraceraJSONValue] = [:], attributes: [String: TraceraJSONValue]? = nil) -> String? {
        capture(type: "custom", name: name, data: data, attributes: attributes)
    }

    @discardableResult
    public func captureMetric(name: String, value: Double, unit: String? = nil, attributes: [String: TraceraJSONValue]? = nil) -> String? {
        var data: [String: TraceraJSONValue] = ["metricName": .string(name), "value": .number(value)]
        if let unit { data["unit"] = .string(unit) }
        return capture(type: "performance", name: "custom_metric", data: data, attributes: attributes)
    }

    @discardableResult
    public func capture(error: Error, attributes: [String: TraceraJSONValue]? = nil, fingerprint: [String]? = nil) -> String? {
        var data: [String: TraceraJSONValue] = [
            "severity": .string("error"),
            "errorName": .string(String(describing: type(of: error)).traceraPrefix(160)),
            "message": .string(String(describing: error).traceraPrefix(2_000)),
        ]
        if let fingerprint, !fingerprint.isEmpty {
            data["fingerprint"] = .array(fingerprint.prefix(8).map { .string($0.traceraPrefix(160)) })
        }
        return capture(type: "error", name: "handled", data: data, attributes: attributes)
    }

    public func addBreadcrumb(category: String, message: String, level: String? = "info", data: [String: TraceraJSONValue]? = nil) {
        let validCategory = ["navigation", "click", "http", "console", "lifecycle", "custom"].contains(category) ? category : "custom"
        let validLevel = level.flatMap { ["info", "warning", "error"].contains($0) ? $0 : nil }
        var acceptedData = data
        if let data, !TraceraProtocolValidator.acceptsBreadcrumbData(data) {
            acceptedData = nil
            recordDiagnostic("BREADCRUMB_DATA_DROPPED")
        }
        let crumb = TraceraBreadcrumb(category: validCategory, message: message, level: validLevel, data: acceptedData)
        let snapshot: [TraceraBreadcrumb]? = lock.withLock {
            guard !closed, !optedOut else { return nil }
            breadcrumbs.append(crumb)
            if breadcrumbs.count > 30 {
                breadcrumbs.removeFirst(breadcrumbs.count - 30)
            }
            return breadcrumbs
        }
        if let snapshot {
            schedulePersistBreadcrumbs(snapshot)
        }
    }

    /// Stops capture and delivery at once and deletes everything not yet delivered: queued
    /// events, breadcrumbs and pending crash evidence. A batch the collector already
    /// received cannot be recalled.
    public func optOut() {
        let inFlight: Task<TraceraDurableCollectSuccess, Error>? = lock.withLock {
            guard !closed else { return nil }
            optedOut = true
            crashRecoveryPending = false
            breadcrumbs.removeAll()
            defer { delivery = nil }
            return delivery
        }
        guard !lock.withLock({ closed }) else { return }
        inFlight?.cancel()
        updateCrashHandlers()
        let manager = FileManager.default
        crashHandlerLock.withLock {
            // Handlers that a concurrent optIn() has just installed own these files again.
            guard !crashHandlersInstalled else { return }
            try? manager.removeItem(at: pendingCrashFile)
            try? manager.removeItem(at: pendingExceptionFile)
        }
        let file = breadcrumbsFile
        breadcrumbQueue.async { try? manager.removeItem(at: file) }
        storageQueue.async { [weak self] in
            guard let self else { return }
            for evidence in [self.crashSidecarFile, self.previousCrashSidecarFile, self.previousBreadcrumbsFile] {
                try? manager.removeItem(at: evidence)
            }
            do { try self.outbox.clear() }
            catch { self.recordDiagnostic("OUTBOX_CLEAR_FAILED", message: String(describing: error)) }
        }
    }

    public func optIn() {
        let now = TraceraClock.now
        let shouldPersist: Bool = lock.withLock {
            guard !closed, optedOut else { return false }
            optedOut = false
            breadcrumbs.removeAll()
            if let loaded = try? Self.loadClientId(directory: storageRoot) {
                clientId = loaded
            }
            persistSessionLocked(now: now, force: true)
            return true
        }
        if shouldPersist {
            updateCrashHandlers()
            scheduleCrashRecovery()
            schedulePersistBreadcrumbs([])
            schedulePersistCrashSidecar()
        }
    }

    public func isOptedOut() -> Bool {
        lock.withLock { optedOut }
    }

    public func clearUser() {
        setUser(id: nil, name: nil)
    }

    public func setUser(id: String?, name: String? = nil) {
        if let id, !id.isEmpty, !Self.validIdentityText(id, maximum: 200) {
            recordDiagnostic("USER_ID_REJECTED")
            return
        }
        if let name, !Self.validIdentityText(name, maximum: 200) {
            recordDiagnostic("USER_NAME_REJECTED")
            return
        }
        let normalizedId = id?.isEmpty == true ? nil : id
        let normalizedName = normalizedId == nil ? nil : name
        let action: (updated: Bool, shouldRotate: Bool) = lock.withLock {
            guard !closed else { return (false, false) }
            if rotatingSession {
                pendingUser = (normalizedId, normalizedName)
                return (false, false)
            }
            let previousId = userId
            let isLogout = previousId != nil && normalizedId == nil
            let isSwitch = previousId != nil && normalizedId != nil && previousId != normalizedId
            if isLogout || isSwitch {
                return (true, true)
            }
            userId = normalizedId
            userName = normalizedName
            return (true, false)
        }
        if action.shouldRotate {
            rotateSession(at: TraceraClock.now, switchingTo: (normalizedId, normalizedName))
            if !lock.withLock({ optedOut }) {
                schedulePersistBreadcrumbs([])
            }
        } else if action.updated {
            schedulePersistCrashSidecar()
        }
    }

    @discardableResult
    public func captureJavaScriptError(name: String, errorName: String, message: String, stack: String?, correlationId: String) -> String? {
        var data: [String: TraceraJSONValue] = [
            "severity": .string("error"),
            "errorName": .string(errorName),
            "message": .string(message.traceraPrefix(2_000)),
        ]
        if let stack { data["stack"] = .string(stack.traceraPrefix(16_000)) }
        return capture(type: "error", name: name, data: data, attributes: ["correlationId": .string(correlationId)])
    }

    public func setTags(_ values: [String: TraceraJSONValue?]) {
        let accepted = lock.withLock { () -> Bool in
            guard !closed else { return true }
            var next = tags
            for (key, value) in values {
                if let value { next[key] = value } else { next.removeValue(forKey: key) }
            }
            guard Self.validTags(next) else { return false }
            tags = next
            return true
        }
        if !accepted {
            recordDiagnostic("TAGS_REJECTED")
        } else {
            schedulePersistCrashSidecar()
        }
    }

    internal func updateNetworkType(_ value: String?) {
        let normalized = value?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let updated = lock.withLock { () -> Bool in
            guard !closed else { return false }
            let next = normalized.flatMap { value in
                value.isEmpty || value.traceraLength > 80 ? nil : value
            }
            guard next != networkType else { return false }
            networkType = next
            return true
        }
        if updated {
            schedulePersistCrashSidecar()
        }
    }

    public func resetSession(at: Int64 = TraceraClock.now) {
        rotateSession(at: at)
    }

    public func beginHTTPRequest(url: URL, method: String = "GET", at: Int64 = TraceraClock.now) -> TraceraNetworkSpan? {
        ensureSession()
        let collection = effectiveCollection(at: at)
        let collector = Self.sanitize(url: normalizedServerURL)!
        guard collection.networkEnabled, collection.state.detailSessionSelected, let sanitized = Self.sanitize(url: url), !Self.isSameOrChildURL(sanitized, of: collector), !collection.ignoredHTTPURLPrefixes.contains(where: sanitized.hasPrefix) else { return nil }
        return lock.withLock {
            guard !closed else { return nil }
            return TraceraNetworkSpan(
                url: sanitized,
                method: method.uppercased(),
                startedAt: at,
                context: TraceraEventContext(clientId: clientId, sessionId: sessionId, userId: userId, userName: userName, environment: options.environment, appVersion: options.appVersion ?? processBuild?.applicationVersion, networkType: networkType, tags: tags.isEmpty ? nil : tags, collectionPolicy: collection.state, build: processBuild),
                viewId: view?.id,
                route: view?.name,
                pageIdentity: view?.pageIdentity
            )
        }
    }

    @discardableResult
    public func finishHTTPRequest(_ span: TraceraNetworkSpan, status: Int?, responseSize: Int? = nil, transportState: String = "completed", responseRequestId: String? = nil, responseTraceparent: String? = nil, at: Int64 = TraceraClock.now) -> String? {
        let successful = transportState == "completed" && (status.map { (200 ... 399).contains($0) } ?? false)
        let defaultOutcome = successful ? "success" : "failure"
        let defaultRequestId = Self.correlation(responseRequestId)
        let defaultTraceId = Self.traceId(traceparent: responseTraceparent)
        var classification = TraceraRequestClassification(outcome: defaultOutcome, requestId: defaultRequestId, traceId: defaultTraceId)
        var outcomeSource = "sdk_default"
        if let hook = options.checkRequest {
            do {
                let changed = try hook(TraceraRequestClassificationContext(url: span.url, method: span.method, status: status, transportState: transportState, defaultOutcome: defaultOutcome, requestId: defaultRequestId, traceId: defaultTraceId))
                guard ["success", "failure"].contains(changed.outcome),
                      Self.validClassificationText(changed.message, maximum: 300),
                      Self.validClassificationText(changed.requestId, maximum: 300),
                      Self.validClassificationText(changed.traceId, maximum: 300) else {
                    throw TraceraProtocolError.invalid("checkRequest")
                }
                classification = changed
                outcomeSource = "check_request"
            } catch {
                outcomeSource = "sdk_default_after_hook_failure"
                recordDiagnostic("CHECK_REQUEST_FAILED", message: String(describing: error))
            }
        }
        var data: [String: TraceraJSONValue] = [
            "url": .string(span.url),
            "method": .string(span.method),
            "status": status.map { .number(Double($0)) } ?? .null,
            "durationMs": .number(Double(max(0, at - span.startedAt))),
            "transportState": .string(transportState),
            "outcome": .string(classification.outcome),
            "outcomeSource": .string(outcomeSource),
        ]
        if let message = classification.message { data["outcomeMessage"] = .string(message) }
        if let requestId = classification.requestId { data["requestId"] = .string(requestId) }
        if let traceId = classification.traceId { data["traceId"] = .string(traceId) }
        if let responseSize { data["responseSize"] = .number(Double(max(0, responseSize))) }
        return capture(type: "network", name: "http", data: data, at: span.startedAt, frozenView: span.viewId.map { ($0, span.route ?? "", span.pageIdentity) }, frozenContext: span.context, useCurrentView: false)
    }

    @discardableResult
    public func appStart(kind: String = "unknown", at: Int64 = TraceraClock.now) -> String? {
        capture(type: "lifecycle", name: "app_start", data: ["startKind": .string(kind)], at: at, useCurrentView: false)
    }

    @discardableResult
    public func appForeground(at: Int64 = TraceraClock.now) -> String? {
        guard lock.withLock({ !closed }) else { return nil }
        hangMonitor?.resume()
        ensureSession()
        lock.withLock { if view?.visibleStartedAt == nil { view?.visibleStartedAt = at } }
        addBreadcrumb(category: "lifecycle", message: "app_foreground", level: "info")
        return capture(type: "lifecycle", name: "app_foreground", data: ["reason": .string("platform")], at: at, useCurrentView: false)
    }

    @discardableResult
    public func appBackground(at: Int64 = TraceraClock.now) -> String? {
        guard lock.withLock({ !closed }) else { return nil }
        hangMonitor?.pause()
        ensureSession()
        lock.withLock {
            if let startedAt = view?.visibleStartedAt {
                view?.visibleDurationMs += max(0, at - startedAt)
                view?.visibleStartedAt = nil
            }
            if !optedOut {
                persistSessionLocked(now: TraceraClock.now, force: true)
            }
        }
        addBreadcrumb(category: "lifecycle", message: "app_background", level: "info")
        return capture(type: "lifecycle", name: "app_background", data: ["reason": .string("platform")], at: at, useCurrentView: false)
    }

    @discardableResult
    public func appStartPerformance(kind: String, durationMs: Int64, at: Int64 = TraceraClock.now) -> String? {
        capture(type: "performance", name: "app_start", data: [
            "startKind": .string(kind),
            "durationMs": .number(Double(max(0, durationMs))),
        ], at: at, useCurrentView: false)
    }

    @discardableResult
    public func screenRender(_ name: String, durationMs: Int64, milestone: String = "first_frame", at: Int64 = TraceraClock.now) -> String? {
        capture(type: "performance", name: "screen_render", data: [
            "screenName": .string(name),
            "durationMs": .number(Double(max(0, durationMs))),
            "milestone": .string(milestone),
        ], at: at)
    }

    @discardableResult
    public func screenView(_ route: String, name: String? = nil, at: Int64 = TraceraClock.now) -> String? {
        openScreen(route, name: name, at: at, screenId: nil).eventId
    }

    /// Opens a screen and returns a stable screen token that `exitScreen(_:reason:at:)`
    /// can later close safely, even across animated transitions or session rotations.
    @discardableResult
    internal func enterScreen(_ route: String, name: String? = nil, at: Int64 = TraceraClock.now) -> String? {
        openScreen(route, name: name, at: at, screenId: nil).screenId
    }

    @discardableResult
    internal func exitScreen(_ screenId: String, reason: String = "navigation", at: Int64 = TraceraClock.now) -> String? {
        screenEndInternal(reason: reason, at: at, expectedScreenId: screenId)
    }

    @discardableResult
    private func openScreen(_ route: String, name: String?, at: Int64, screenId: String?) -> (eventId: String?, screenId: String?) {
        guard lock.withLock({ !closed }) else { return (nil, nil) }
        ensureSession()
        _ = screenEndInternal(reason: "navigation", at: at, expectedScreenId: nil)
        let identifier = "view-\(UUID().uuidString.lowercased())"
        let resolvedScreenId = screenId ?? identifier
        let normalizedName = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let pageIdentity: TraceraPageIdentity? = (normalizedName?.isEmpty == false)
            ? TraceraPageIdentity(key: route, name: normalizedName)
            : nil
        let didOpen = lock.withLock { () -> Bool in
            guard !closed else { return false }
            view = TraceraViewState(
                id: identifier,
                screenId: resolvedScreenId,
                name: route,
                pageIdentity: pageIdentity,
                visibleStartedAt: at,
                visibleDurationMs: 0
            )
            return true
        }
        guard didOpen else { return (nil, nil) }
        addBreadcrumb(category: "navigation", message: route, level: "info")
        let eventId = capture(type: "view", name: "screen_view", data: ["screenName": .string(route)], at: at)
        return (eventId, resolvedScreenId)
    }

    @discardableResult
    public func screenEnd(reason: String = "navigation", at: Int64 = TraceraClock.now) -> String? {
        screenEndInternal(reason: reason, at: at, expectedScreenId: nil)
    }

    @discardableResult
    private func screenEndInternal(reason: String, at: Int64, expectedScreenId: String?) -> String? {
        if !lock.withLock({ rotatingSession }) { ensureSession() }
        let current: TraceraViewState? = lock.withLock {
            guard !closed else { return nil }
            guard var current = view else { return nil }
            if let expectedScreenId, current.screenId != expectedScreenId {
                return nil
            }
            if let startedAt = current.visibleStartedAt { current.visibleDurationMs += max(0, at - startedAt) }
            view = nil
            return current
        }
        guard let current else { return nil }
        return capture(type: "view", name: "screen_end", data: [
            "screenName": .string(current.name),
            "durationMs": .number(Double(current.visibleDurationMs)),
            "reason": .string(reason),
        ], at: at, frozenView: (current.id, current.name, current.pageIdentity))
    }

    public func flush() async {
        await withCheckedContinuation { continuation in
            let shouldStart = lock.withLock { () -> Bool in
                if closed {
                    continuation.resume()
                    return false
                }
                flushWaiters.append(continuation)
                if flushing { return false }
                flushing = true
                return true
            }
            if shouldStart {
                Task {
                    await self.performFlush()
                    let waiters = self.lock.withLock {
                        self.flushing = false
                        let values = self.flushWaiters
                        self.flushWaiters.removeAll()
                        return values
                    }
                    for waiter in waiters { waiter.resume() }
                }
            }
        }
    }

    private func drainStorageQueue() async {
        await withCheckedContinuation { continuation in
            storageQueue.async {
                continuation.resume()
            }
        }
    }

    private func drainBreadcrumbQueue() async {
        await withCheckedContinuation { continuation in
            breadcrumbQueue.async {
                continuation.resume()
            }
        }
    }

    private func performFlush() async {
        await drainStorageQueue()
        guard TraceraClock.elapsed >= lock.withLock({ retryNotBefore }) else { return }
        let deadline = TraceraClock.now + 15_000
        var sentBatches = 0
        while sentBatches < 200, TraceraClock.now <= deadline {
            if lock.withLock({ closed || optedOut }) { return }
            await drainStorageQueue()
            let due: [TraceraOutboxItem]
            do {
                due = try outbox.due(limit: options.batchMaxEvents)
            } catch {
                recordDiagnostic("DELIVERY_FAILED", message: String(describing: error))
                return
            }
            guard let first = due.first else { return }
            let batchId = "batch-\(UUID().uuidString.lowercased())"
            let context = first.context
            let deliveryMeta = TraceraCollectMeta(
                sentAt: TraceraClock.now,
                sdkName: "tracera-apple",
                sdkVersion: TRACERA_APPLE_SDK_VERSION,
                runtimePlatform: "ios",
                framework: options.framework,
                sessionId: context.sessionId,
                clientId: context.clientId,
                userId: context.userId,
                userName: context.userName,
                environment: context.environment,
                appVersion: context.appVersion ?? context.build?.applicationVersion,
                deviceType: device.type,
                deviceModel: device.model,
                os: device.os,
                networkType: context.networkType,
                screenWidth: device.screenWidth,
                screenHeight: device.screenHeight,
                tags: context.tags,
                collectionPolicy: context.collectionPolicy,
                build: context.build
            )
            let candidates = Array(due.prefix(while: { $0.context == context }))
            var lowerBound = 1
            var upperBound = candidates.count
            var validCount = 0
            while lowerBound <= upperBound {
                let count = lowerBound + (upperBound - lowerBound) / 2
                let candidate = Array(candidates.prefix(count))
                let candidateIds = candidate.map(\.event.eventId)
                let candidateEnvelope = TraceraCollectEnvelope(
                    meta: deliveryMeta,
                    events: candidate.map(\.event),
                    delivery: TraceraDurableDelivery(batchId: batchId, eventIds: candidateIds),
                    extensions: options.requestExtensions
                )
                if (try? TraceraProtocolValidator.validateCollect(data: JSONEncoder().encode(candidateEnvelope))) != nil {
                    validCount = count
                    lowerBound = count + 1
                } else {
                    upperBound = count - 1
                }
            }
            let batch = Array(candidates.prefix(validCount))
            guard !batch.isEmpty else {
                recordDiagnostic("DELIVERY_BATCH_REJECTED")
                do { try outbox.markFailed(eventIds: [first.event.eventId]) }
                catch { recordDiagnostic("OUTBOX_RETRY_FAILED", message: String(describing: error)) }
                sentBatches += 1
                continue
            }
            let eventIds = batch.map(\.event.eventId)
            let eventIdSet = Set(eventIds)
            let envelope = TraceraCollectEnvelope(
                meta: deliveryMeta,
                events: batch.map(\.event),
                delivery: TraceraDurableDelivery(batchId: batchId, eventIds: eventIds),
                extensions: options.requestExtensions
            )
            // Started under the lock, so that optOut() either prevents this request or cancels it.
            let request = lock.withLock { () -> Task<TraceraDurableCollectSuccess, Error>? in
                guard !optedOut else { return nil }
                let sender = self.transport
                let task = Task { try await sender.send(envelope: envelope) }
                delivery = task
                return task
            }
            guard let request else { return }
            do {
                let response = try await request.value
                let terminal = response.receipt.terminalEventIds
                try outbox.acknowledge(eventIds: terminal)
                for code in response.diagnostics { recordDiagnostic(code) }
                if let policy = response.collectionPolicy { applyRemoteCollectionPolicy(policy) }
                let remaining = eventIdSet.subtracting(terminal)
                if !remaining.isEmpty { try outbox.deferRetry(eventIds: remaining) }
                sentBatches += 1
            } catch {
                if lock.withLock({ optedOut }) { return }
                let isTerminal = (error as? TraceraTransportError)?.isTerminalSchemaRejection ?? false
                let retryAfterMs = (error as? TraceraTransportError)?.retryAfterMs ?? 0
                do {
                    if isTerminal {
                        try outbox.markFailed(eventIds: eventIdSet)
                    } else {
                        // The collector asked this client to wait, not just this batch.
                        if retryAfterMs > 0 { lock.withLock { retryNotBefore = TraceraClock.elapsed + retryAfterMs } }
                        try outbox.deferRetry(eventIds: eventIdSet, retryAfterMs: retryAfterMs)
                    }
                } catch {
                    recordDiagnostic("OUTBOX_RETRY_FAILED", message: String(describing: error))
                }
                recordDiagnostic("DELIVERY_FAILED", message: String(describing: error))
                return
            }
        }
    }

    public func diagnosticSnapshot() -> [TraceraDiagnostic] {
        var values = lock.withLock {
            diagnostics.keys.sorted().compactMap { code in
                diagnostics[code].map { TraceraDiagnostic(code: code, count: $0.count, lastMessage: $0.message) }
            }
        }
        for (code, count) in outbox.diagnosticSnapshot() {
            if let index = values.firstIndex(where: { $0.code == code }) {
                let current = values[index]
                values[index] = TraceraDiagnostic(code: code, count: min(Int.max, current.count + count), lastMessage: current.lastMessage)
            } else {
                values.append(TraceraDiagnostic(code: code, count: count, lastMessage: nil))
            }
        }
        return values.sorted { $0.code < $1.code }
    }

    public func close() async {
        _ = screenEnd(reason: "destroy")
        let state: (cleanups: [() -> Void], timer: DispatchSourceTimer?, shouldAwaitFlush: Bool) = lock.withLock {
            if closed { return ([], nil, false) }
            if !optedOut {
                persistSessionLocked(now: TraceraClock.now, force: true)
            }
            closed = true
            let values = self.cleanups.reversed()
            self.cleanups.removeAll()
            let timer = flushTimer
            flushTimer = nil
            return (Array(values), timer, flushing)
        }
        state.timer?.setEventHandler {}
        state.timer?.cancel()
        for cleanup in state.cleanups { cleanup() }
        if state.shouldAwaitFlush {
            await withCheckedContinuation { continuation in
                let shouldResumeNow = lock.withLock { () -> Bool in
                    guard flushing else { return true }
                    flushWaiters.append(continuation)
                    return false
                }
                if shouldResumeNow {
                    continuation.resume()
                }
            }
        }
        await drainStorageQueue()
        await drainBreadcrumbQueue()
        outbox.close()
        Self.activeLock.withLock { if Self.activeClient === self { Self.activeClient = nil } }
    }

    private func startFlushTimer() {
        lock.withLock {
            guard !closed, flushTimer == nil else { return }
            let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
            timer.schedule(
                deadline: .now() + .milliseconds(Int(options.flushIntervalMs)),
                repeating: .milliseconds(Int(options.flushIntervalMs)),
                leeway: .milliseconds(min(1_000, Int(options.flushIntervalMs / 10)))
            )
            timer.setEventHandler { [weak self] in
                guard let self else { return }
                Task { await self.flush() }
            }
            flushTimer = timer
            timer.resume()
        }
    }

    private func validateInitialConfiguration() throws {
        let context = TraceraEventContext(
            clientId: clientId,
            sessionId: sessionId,
            userId: userId,
            userName: userName,
            environment: options.environment,
            appVersion: options.appVersion ?? processBuild?.applicationVersion,
            networkType: networkType,
            tags: tags.isEmpty ? nil : tags,
            collectionPolicy: effectiveCollection(at: TraceraClock.now).state,
            build: processBuild
        )
        let event = TraceraEvent(type: "custom", name: "configuration_check", data: [:])
        let envelope = TraceraCollectEnvelope(
            meta: TraceraCollectMeta(
                sentAt: TraceraClock.now,
                sdkName: "tracera-apple",
                sdkVersion: TRACERA_APPLE_SDK_VERSION,
                runtimePlatform: "ios",
                framework: options.framework,
                sessionId: context.sessionId,
                clientId: context.clientId,
                userId: context.userId,
                userName: context.userName,
                environment: context.environment,
                appVersion: context.appVersion ?? context.build?.applicationVersion,
                deviceType: device.type,
                deviceModel: device.model,
                os: device.os,
                networkType: context.networkType,
                screenWidth: device.screenWidth,
                screenHeight: device.screenHeight,
                tags: context.tags,
                collectionPolicy: context.collectionPolicy,
                build: context.build
            ),
            events: [event],
            delivery: nil,
            extensions: options.requestExtensions
        )
        try TraceraProtocolValidator.validateCollect(data: JSONEncoder().encode(envelope))
    }

    private func capture(type: String, name: String, data: [String: TraceraJSONValue], attributes: [String: TraceraJSONValue]? = nil, at: Int64 = TraceraClock.now, frozenView: (String, String, TraceraPageIdentity?)? = nil, frozenContext: TraceraEventContext? = nil, useCurrentView: Bool = true) -> String? {
        guard lock.withLock({ !closed && !optedOut }) else { return nil }
        if !lock.withLock({ rotatingSession }) { ensureSession() }
        let collection = effectiveCollection(at: at)
        if (type == "view" || type == "performance") && !collection.basePerformanceEnabled { return nil }
        if type == "network" && !collection.networkEnabled { return nil }
        if type == "error" && !collection.errorEnabled { return nil }
        if type == "custom" && !collection.behaviorCustomEnabled { return nil }

        var enrichedData = data
        if type == "error" {
            let errorMessage: String
            if case let .string(msg)? = data["message"] { errorMessage = msg } else { errorMessage = "" }
            let errorNameStr: String
            if case let .string(en)? = data["errorName"] { errorNameStr = en } else { errorNameStr = name }
            if !collection.ignoredErrorPatterns.isEmpty && Self.matchesIgnoredErrorPattern(errorName: errorNameStr, message: errorMessage, patterns: collection.ignoredErrorPatterns) {
                recordDiagnostic("ERROR_IGNORED_BY_POLICY")
                return nil
            }
            if !["native_crash", "anr", "app_hang"].contains(name) {
                let rateKey = "\(name):\(errorNameStr):\(errorMessage.prefix(120))"
                if !allowErrorByRateLimit(key: rateKey, now: at) {
                    recordDiagnostic("ERROR_RATE_LIMITED")
                    return nil
                }
            }
            if enrichedData["breadcrumbs"] == nil {
                let crumbs = lock.withLock { breadcrumbs }
                if !crumbs.isEmpty {
                    enrichedData["breadcrumbs"] = .array(crumbs.map { $0.toJSONValue() })
                }
            }
        }
        let snapshot = lock.withLock { () -> (TraceraEventContext, (String, String, TraceraPageIdentity?)?)? in
            guard !closed && !optedOut else { return nil }
            let context = frozenContext ?? TraceraEventContext(clientId: clientId, sessionId: sessionId, userId: userId, userName: userName, environment: options.environment, appVersion: options.appVersion ?? processBuild?.applicationVersion, networkType: networkType, tags: tags.isEmpty ? nil : tags, collectionPolicy: collection.state, build: processBuild)
            let current = frozenView ?? (useCurrentView ? view.map { ($0.id, $0.name, $0.pageIdentity) } : nil)
            return (context, current)
        }
        guard let snapshot else { return nil }
        if !collection.ignoredPageURLPrefixes.isEmpty {
            let routeValue = snapshot.1?.1
            let pageKeyValue = snapshot.1?.2?.key
            if (routeValue != nil && collection.ignoredPageURLPrefixes.contains(where: { routeValue!.hasPrefix($0) })) ||
                (pageKeyValue != nil && collection.ignoredPageURLPrefixes.contains(where: { pageKeyValue!.hasPrefix($0) })) {
                return nil
            }
        }
        var event = TraceraEvent(
            timestamp: at,
            type: type,
            name: name,
            viewId: snapshot.1?.0,
            route: snapshot.1?.1,
            pageIdentity: snapshot.1?.2,
            data: enrichedData,
            attributes: attributes
        )
        if let hook = options.beforeEvent {
            guard let transformed = hook(event),
                  transformed.eventId == event.eventId,
                  transformed.timestamp == event.timestamp,
                  transformed.type == event.type,
                  transformed.name == event.name,
                  transformed.viewId == event.viewId,
                  transformed.route == event.route,
                  transformed.pageIdentity == event.pageIdentity else {
                recordDiagnostic("BEFORE_EVENT_REJECTED")
                return nil
            }
            event = transformed
        }
        let critical = type == "error" && ["native_crash", "anr", "app_hang"].contains(name)
        if critical { event = Self.fitNativeFailure(event) }
        do {
            let resolvedAppVersion = snapshot.0.appVersion ?? snapshot.0.build?.applicationVersion
            let meta = TraceraCollectMeta(sentAt: at, sdkName: "tracera-apple", sdkVersion: TRACERA_APPLE_SDK_VERSION, runtimePlatform: "ios", framework: options.framework, sessionId: snapshot.0.sessionId, clientId: snapshot.0.clientId, userId: snapshot.0.userId, userName: snapshot.0.userName, environment: snapshot.0.environment, appVersion: resolvedAppVersion, deviceType: device.type, deviceModel: device.model, os: device.os, networkType: snapshot.0.networkType, screenWidth: device.screenWidth, screenHeight: device.screenHeight, tags: snapshot.0.tags, collectionPolicy: snapshot.0.collectionPolicy, build: snapshot.0.build)
            try TraceraProtocolValidator.validateCollect(data: JSONEncoder().encode(TraceraCollectEnvelope(meta: meta, events: [event], delivery: nil)))
            let capturedContext = snapshot.0
            let capturedEvent = event
            storageQueue.async { [weak self] in
                // Captured before optOut(), but only stored after its cleanup.
                guard let self, !self.lock.withLock({ self.optedOut }) else { return }
                do {
                    let kept = try self.outbox.enqueue(capturedEvent, context: capturedContext, critical: critical, now: at)
                    if !kept {
                        self.recordDiagnostic("OUTBOX_DROPPED")
                    }
                } catch {
                    self.recordDiagnostic("CAPTURE_REJECTED", message: String(describing: error))
                }
            }
            return event.eventId
        } catch {
            recordDiagnostic("CAPTURE_REJECTED", message: String(describing: error))
            return nil
        }
    }

    private func buildNativeFailureEvent(
        name: String,
        errorName: String,
        message: String,
        mechanism: String,
        stack: String,
        frames: [[String: TraceraJSONValue]] = [],
        crashReportId: String? = nil,
        binaryImages: [TraceraNativeBinaryImage]? = nil,
        durationMs: Int64? = nil,
        occurredAt: Int64 = TraceraClock.now
    ) -> [String: TraceraJSONValue] {
        var thread: [String: TraceraJSONValue] = [
            "id": .string("main"),
            "name": .string("main"),
            "crashed": .bool(true),
            "stack": .string(stack.traceraPrefix(32_000)),
        ]
        if !frames.isEmpty {
            thread["frames"] = .array(frames.prefix(128).map { .object($0) })
        }
        var data: [String: TraceraJSONValue] = [
            "severity": .string(name == "native_crash" ? "fatal" : "error"),
            "errorName": .string(errorName.traceraPrefix(160).traceraTrimmed),
            "message": .string(message.traceraPrefix(2_000)),
            "mechanism": .string(mechanism),
            "crashedThreadId": .string("main"),
            "threads": .array([.object(thread)]),
        ]
        if let crashReportId, !crashReportId.isEmpty {
            data["crashReportId"] = .string(crashReportId)
        }
        if let binaryImages, !binaryImages.isEmpty {
            data["binaryImages"] = .array(binaryImages.prefix(Int(TRACERA_CRASH_MAX_IMAGES)).map { $0.toJSONValue() })
        }
        if let durationMs { data["durationMs"] = .number(Double(durationMs)) }
        return data
    }

    private func captureNativeFailure(
        name: String,
        errorName: String,
        message: String,
        mechanism: String,
        stack: String,
        frames: [[String: TraceraJSONValue]] = [],
        crashReportId: String? = nil,
        binaryImages: [TraceraNativeBinaryImage]? = nil,
        durationMs: Int64? = nil,
        occurredAt: Int64 = TraceraClock.now,
        frozenContext: TraceraEventContext? = nil,
        useCurrentView: Bool = true
    ) {
        let resolvedImages = binaryImages ?? (initialBinaryImages.isEmpty ? nil : initialBinaryImages)
        let data = buildNativeFailureEvent(
            name: name,
            errorName: errorName,
            message: message,
            mechanism: mechanism,
            stack: stack,
            frames: frames,
            crashReportId: crashReportId,
            binaryImages: resolvedImages,
            durationMs: durationMs,
            occurredAt: occurredAt
        )
        _ = capture(type: "error", name: name, data: data, at: occurredAt, frozenContext: frozenContext, useCurrentView: useCurrentView)
    }

    private func commitCrashRecoveryOnStorageQueue(
        errorName: String,
        message: String,
        mechanism: String,
        stack: String,
        frames: [[String: TraceraJSONValue]],
        crashReportId: String,
        occurredAt: Int64,
        sidecar: TraceraCrashSidecar?
    ) -> Bool {
        guard !lock.withLock({ closed || optedOut }) else { return false }
        let frozenContext = previousRunContext(sidecar: sidecar, policy: effectiveCollection(at: occurredAt).state)
        // Load addresses of this process say nothing about the previous one.
        let binaryImages = sidecar.flatMap { $0.binaryImages ?? $0.build?.binaryImages } ?? initialBinaryImages.map {
            TraceraNativeBinaryImage(imageId: $0.imageId, arch: $0.arch, abi: $0.abi, name: $0.name, sizeBytes: $0.sizeBytes, uuid: $0.uuid, buildId: $0.buildId)
        }
        var data = buildNativeFailureEvent(
            name: "native_crash",
            errorName: errorName,
            message: message,
            mechanism: mechanism,
            stack: stack,
            frames: frames,
            crashReportId: crashReportId,
            binaryImages: binaryImages.isEmpty ? nil : binaryImages,
            occurredAt: occurredAt
        )
        if sidecar != nil {
            let persistedCrumbs = Self.loadBreadcrumbs(file: previousBreadcrumbsFile)
            if !persistedCrumbs.isEmpty {
                data["breadcrumbs"] = .array(persistedCrumbs.map { $0.toJSONValue() })
            }
        }
        var event = TraceraEvent(
            timestamp: occurredAt,
            type: "error",
            name: "native_crash",
            viewId: nil,
            route: nil,
            data: data,
            attributes: nil
        )
        if let hook = options.beforeEvent {
            guard let transformed = hook(event),
                  transformed.eventId == event.eventId,
                  transformed.timestamp == event.timestamp,
                  transformed.type == event.type,
                  transformed.name == event.name,
                  transformed.viewId == event.viewId,
                  transformed.route == event.route else {
                recordDiagnostic("BEFORE_EVENT_REJECTED")
                return true
            }
            event = transformed
        }
        event = Self.fitNativeFailure(event)
        do {
            let meta = TraceraCollectMeta(
                sentAt: occurredAt,
                sdkName: "tracera-apple",
                sdkVersion: TRACERA_APPLE_SDK_VERSION,
                runtimePlatform: "ios",
                framework: options.framework,
                sessionId: frozenContext.sessionId,
                clientId: frozenContext.clientId,
                userId: frozenContext.userId,
                userName: frozenContext.userName,
                environment: frozenContext.environment,
                appVersion: frozenContext.appVersion ?? frozenContext.build?.applicationVersion,
                deviceType: device.type,
                deviceModel: device.model,
                os: device.os,
                networkType: frozenContext.networkType,
                screenWidth: device.screenWidth,
                screenHeight: device.screenHeight,
                tags: frozenContext.tags,
                collectionPolicy: frozenContext.collectionPolicy,
                build: frozenContext.build
            )
            try TraceraProtocolValidator.validateCollect(data: JSONEncoder().encode(TraceraCollectEnvelope(meta: meta, events: [event], delivery: nil)))
        } catch {
            // An invalid event stays invalid on every later launch.
            recordDiagnostic("CRASH_RECOVERY_FAILED", message: String(describing: error))
            return true
        }
        do {
            return try outbox.enqueue(event, context: frozenContext, critical: true, now: occurredAt)
        } catch {
            // Storage may work next time; the evidence is kept.
            recordDiagnostic("CRASH_RECOVERY_FAILED", message: String(describing: error))
            return false
        }
    }

    /// The identity of the run that failed. Adopted evidence is used as a whole: what it leaves
    /// empty was empty then, and must not be filled in from the user or tags of this run.
    private func previousRunContext(sidecar: TraceraCrashSidecar?, policy: TraceraCollectionPolicyState) -> TraceraEventContext {
        let build = sidecar?.build ?? processBuild ?? TraceraBuildIdentity(
            applicationId: Bundle.main.bundleIdentifier ?? "io.tracera.apple",
            applicationVersion: sidecar?.appVersion ?? options.appVersion ?? "0",
            buildNumber: "0",
            debugArtifactId: options.debugArtifactId,
            nativeArchitecture: Self.nativeArchitecture,
            imageIds: Self.mainImageId.map { [$0] }
        )
        guard let sidecar else {
            return lock.withLock {
                TraceraEventContext(
                    clientId: clientId,
                    sessionId: sessionId,
                    environment: options.environment,
                    appVersion: options.appVersion ?? build.applicationVersion,
                    collectionPolicy: policy,
                    build: build
                )
            }
        }
        return TraceraEventContext(
            clientId: sidecar.clientId,
            sessionId: sidecar.sessionId,
            userId: sidecar.userId,
            userName: sidecar.userName,
            environment: sidecar.environment,
            appVersion: sidecar.appVersion ?? build.applicationVersion,
            networkType: sidecar.networkType,
            tags: sidecar.tags,
            collectionPolicy: sidecar.collectionPolicy,
            build: build
        )
    }

    /// Keeps a crash within the event limit by giving up its least useful evidence first.
    static func fitNativeFailure(_ event: TraceraEvent) -> TraceraEvent {
        var data = event.data
        func list(_ value: TraceraJSONValue?) -> [TraceraJSONValue] {
            if case let .array(items)? = value { return items }
            return []
        }
        func object(_ value: TraceraJSONValue) -> [String: TraceraJSONValue] {
            if case let .object(fields) = value { return fields }
            return [:]
        }
        func candidate() -> TraceraEvent {
            TraceraEvent(eventId: event.eventId, timestamp: event.timestamp, type: event.type, name: event.name, viewId: event.viewId, route: event.route, pageIdentity: event.pageIdentity, data: data, attributes: event.attributes)
        }
        func fits() -> Bool {
            // Measured the way the validator measures it.
            guard let encoded = try? JSONEncoder().encode(candidate()),
                  let value = try? JSONSerialization.jsonObject(with: encoded),
                  let normalized = try? JSONSerialization.data(withJSONObject: value) else { return true }
            return normalized.count <= 64 * 1_024
        }
        func cutThreads(stack: Int? = nil, frames: Int? = nil) {
            data["threads"] = .array(list(data["threads"]).map { thread in
                var fields = object(thread)
                if let stack, case let .string(text)? = fields["stack"] { fields["stack"] = .string(text.traceraPrefix(stack)) }
                if let frames, case let .array(items)? = fields["frames"] { fields["frames"] = .array(Array(items.prefix(frames))) }
                return .object(fields)
            })
        }
        if case let .array(images)? = data["binaryImages"] {
            var used = Set<String>()
            for frame in list(data["threads"]).flatMap({ list(object($0)["frames"]) }) {
                if case let .string(imageId)? = object(frame)["imageId"] { used.insert(imageId) }
            }
            let hits = images.filter { image in
                if case let .string(imageId)? = object(image)["imageId"] { return used.contains(imageId) }
                return false
            }
            data["binaryImages"] = hits.isEmpty ? nil : .array(hits)
        }
        let reductions: [() -> Void] = [
            { data["breadcrumbs"] = data["breadcrumbs"].map { .array(Array(list($0).suffix(10))) } },
            { data["breadcrumbs"] = nil },
            {
                let threads = list(data["threads"])
                let crashed = threads.filter { object($0)["crashed"] == TraceraJSONValue.bool(true) }
                data["threads"] = .array(crashed.isEmpty ? Array(threads.prefix(1)) : crashed)
            },
            { cutThreads(stack: 16_000) },
            { cutThreads(frames: 48) },
            { cutThreads(stack: 4_000) },
            { cutThreads(frames: 16) },
        ]
        for reduce in reductions {
            if fits() { break }
            reduce()
        }
        return candidate()
    }

    /// Brings the process-wide handlers in line with consent and lifetime, whatever order calls arrive in.
    private func updateCrashHandlers() {
        crashHandlerLock.withLock {
            let wanted = options.enableCrashIntegration && !lock.withLock { closed || optedOut }
            guard wanted != crashHandlersInstalled else { return }
            crashHandlersInstalled = wanted
            guard wanted else {
                tracera_crash_uninstall()
                tracera_exception_uninstall()
                return
            }
            if tracera_crash_install(pendingCrashFile.path) != 0 { recordDiagnostic("CRASH_HANDLER_INSTALL_FAILED") }
            if tracera_exception_install(pendingExceptionFile.path) != 0 { recordDiagnostic("EXCEPTION_HANDLER_INSTALL_FAILED") }
        }
    }

    private func hasPendingCrashEvidence() -> Bool {
        [pendingCrashFile, pendingExceptionFile].contains { file in
            let size = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? NSNumber
            return (size?.int64Value ?? 0) > 0
        }
    }

    /// Sets the previous run's evidence aside before anything in this run can overwrite it. If an
    /// earlier recovery did not finish, the evidence already set aside belongs to the pending crash.
    private func setAsidePreviousRun() {
        let manager = FileManager.default
        if manager.fileExists(atPath: previousCrashSidecarFile.path), hasPendingCrashEvidence() { return }
        for (current, previous) in [(crashSidecarFile, previousCrashSidecarFile), (breadcrumbsFile, previousBreadcrumbsFile)] {
            try? manager.removeItem(at: previous)
            try? manager.moveItem(at: current, to: previous)
        }
    }

    private func scheduleCrashRecovery() {
        let pending = lock.withLock { () -> Bool in
            defer { crashRecoveryPending = false }
            return crashRecoveryPending
        }
        guard pending else { return }
        storageQueue.async { [weak self] in
            guard let self, !self.lock.withLock({ self.closed || self.optedOut }) else { return }
            let previousSidecar = Self.loadCrashSidecar(file: self.previousCrashSidecarFile)
            self.recoverPreviousCrashOnStorageQueue(previousSidecar: previousSidecar)
            self.recoverPreviousExceptionOnStorageQueue(previousSidecar: previousSidecar)
            if !self.hasPendingCrashEvidence() {
                try? FileManager.default.removeItem(at: self.previousCrashSidecarFile)
                try? FileManager.default.removeItem(at: self.previousBreadcrumbsFile)
            }
        }
    }

    private func recoverPreviousCrashOnStorageQueue(previousSidecar: TraceraCrashSidecar?) {
        var record = tracera_crash_record()
        guard crashHandlerLock.withLock({ () -> Bool in
            let result = tracera_crash_peek(&record)
            // Written by another version or cut short: it stays unreadable on every later launch.
            if result == EPROTO { _ = tracera_crash_acknowledge() }
            return result == 0
        }) else { return }

        let imageId = withUnsafePointer(to: &record.image_id) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: 40) { String(cString: $0) }
        }
        let recordReportId = withUnsafePointer(to: &record.crash_report_id) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: 64) { String(cString: $0) }
        }
        let resolvedReportId = !recordReportId.isEmpty ? recordReportId : "crash-\(UUID().uuidString.lowercased())"
        // Evidence of another run must not describe this crash.
        let sidecar = previousSidecar?.crashReportId == recordReportId ? previousSidecar : nil
        let imageAddressById = Dictionary((sidecar?.binaryImages ?? []).compactMap { img in
            img.loadAddress.map { (img.imageId, $0) }
        }, uniquingKeysWith: { first, _ in first })

        var frames: [[String: TraceraJSONValue]] = []
        let frameCount = min(Int(record.frame_count), Int(TRACERA_CRASH_MAX_FRAMES))
        withUnsafePointer(to: &record.frame_addresses) { rawAddrsPtr in
            rawAddrsPtr.withMemoryRebound(to: UInt64.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES)) { rawAddrs in
                withUnsafePointer(to: &record.frame_canonical_addresses) { canonicalPtr in
                    canonicalPtr.withMemoryRebound(to: UInt64.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES)) { canonicalAddrs in
                        withUnsafePointer(to: &record.frame_image_ids) { idsPtr in
                            idsPtr.withMemoryRebound(to: CChar.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES) * 40) { idsBase in
                                for index in 0 ..< frameCount {
                                    let frameImageId = String(cString: idsBase.advanced(by: index * 40))
                                    let loadAddr = !frameImageId.isEmpty ? imageAddressById[frameImageId] : nil
                                    // Single-coordinate rule:
                                    // - When runtime binaryImages[].loadAddress is known for this image, emit
                                    //   runtime PC (rawAddrs) paired with imageAddress so symbolizer computes
                                    //   `rawPC - loadAddress` cleanly across any ASLR slide and binary size.
                                    // - When sidecar/loadAddress is absent (e.g. cold-start crash before async
                                    //   sidecar write or lazy dylib), emit unslid canonicalAddrs without
                                    //   imageAddress so Mach-O symbolication still resolves accurately.
                                    let address: UInt64
                                    if loadAddr != nil {
                                        address = rawAddrs[index] != 0 ? rawAddrs[index] : canonicalAddrs[index]
                                    } else {
                                        address = canonicalAddrs[index] != 0 ? canonicalAddrs[index] : rawAddrs[index]
                                    }
                                    guard address != 0 else { continue }
                                    var frame: [String: TraceraJSONValue] = [
                                        "instructionAddress": .string("0x\(String(address, radix: 16))"),
                                    ]
                                    if !frameImageId.isEmpty {
                                        frame["imageId"] = .string(frameImageId)
                                        if let loadAddr {
                                            frame["imageAddress"] = .string(loadAddr)
                                        }
                                    }
                                    frames.append(frame)
                                }
                            }
                        }
                    }
                }
            }
        }
        if frames.isEmpty {
            let loadAddr = !imageId.isEmpty ? imageAddressById[imageId] : nil
            let pc: UInt64
            if loadAddr != nil {
                pc = record.program_counter != 0 ? record.program_counter : record.canonical_program_counter
            } else {
                pc = record.canonical_program_counter != 0 ? record.canonical_program_counter : record.program_counter
            }
            if pc != 0 {
                var frame: [String: TraceraJSONValue] = [
                    "instructionAddress": .string("0x\(String(pc, radix: 16))"),
                ]
                if !imageId.isEmpty {
                    frame["imageId"] = .string(imageId)
                    if let loadAddr {
                        frame["imageAddress"] = .string(loadAddr)
                    }
                }
                frames.append(frame)
            }
        }

        let committed = commitCrashRecoveryOnStorageQueue(
            errorName: "Signal\(record.signal_number)",
            message: "Previous process terminated by signal",
            mechanism: "posix_signal",
            stack: "signal=\(record.signal_number) fault=0x\(String(record.fault_address, radix: 16)) pc=0x\(String(record.program_counter, radix: 16)) frames=\(frames.count)",
            frames: frames,
            crashReportId: resolvedReportId,
            occurredAt: record.occurred_at_ms > 0 ? Int64(record.occurred_at_ms) : TraceraClock.now,
            sidecar: sidecar
        )
        // Crash-safe recovery: ONLY truncate/unlink pending crash artifact AFTER SQLite WAL COMMIT succeeds.
        if committed {
            crashHandlerLock.withLock { _ = tracera_crash_acknowledge() }
        }
    }

    private func recoverPreviousExceptionOnStorageQueue(previousSidecar: TraceraCrashSidecar?) {
        var record = tracera_exception_record()
        guard crashHandlerLock.withLock({ () -> Bool in
            let result = tracera_exception_peek(&record)
            if result == EPROTO { _ = tracera_exception_acknowledge() }
            return result == 0
        }) else { return }

        let name = withUnsafePointer(to: &record.name) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: 160) { String(cString: $0) }
        }
        let reason = withUnsafePointer(to: &record.reason) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: 512) { String(cString: $0) }
        }
        let imageId = withUnsafePointer(to: &record.image_id) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: 40) { String(cString: $0) }
        }
        let recordReportId = withUnsafePointer(to: &record.crash_report_id) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: 64) { String(cString: $0) }
        }
        let resolvedReportId = !recordReportId.isEmpty ? recordReportId : "crash-\(UUID().uuidString.lowercased())"
        // Evidence of another run must not describe this crash.
        let sidecar = previousSidecar?.crashReportId == recordReportId ? previousSidecar : nil
        let imageAddressById = Dictionary((sidecar?.binaryImages ?? []).compactMap { img in
            img.loadAddress.map { (img.imageId, $0) }
        }, uniquingKeysWith: { first, _ in first })

        var frames: [[String: TraceraJSONValue]] = []
        let frameCount = min(Int(record.frame_count), Int(TRACERA_CRASH_MAX_FRAMES))
        withUnsafePointer(to: &record.frame_addresses) { rawAddrsPtr in
            rawAddrsPtr.withMemoryRebound(to: UInt64.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES)) { rawAddrs in
                withUnsafePointer(to: &record.frame_canonical_addresses) { canonicalPtr in
                    canonicalPtr.withMemoryRebound(to: UInt64.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES)) { canonicalAddrs in
                        withUnsafePointer(to: &record.frame_image_ids) { idsPtr in
                            idsPtr.withMemoryRebound(to: CChar.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES) * 40) { idsBase in
                                for index in 0 ..< frameCount {
                                    let frameImageId = String(cString: idsBase.advanced(by: index * 40))
                                    let loadAddr = !frameImageId.isEmpty ? imageAddressById[frameImageId] : nil
                                    // Single-coordinate rule:
                                    // - When runtime binaryImages[].loadAddress is known for this image, emit
                                    //   runtime PC (rawAddrs) paired with imageAddress so symbolizer computes
                                    //   `rawPC - loadAddress` cleanly across any ASLR slide and binary size.
                                    // - When sidecar/loadAddress is absent (e.g. cold-start crash before async
                                    //   sidecar write or lazy dylib), emit unslid canonicalAddrs without
                                    //   imageAddress so Mach-O symbolication still resolves accurately.
                                    let address: UInt64
                                    if loadAddr != nil {
                                        address = rawAddrs[index] != 0 ? rawAddrs[index] : canonicalAddrs[index]
                                    } else {
                                        address = canonicalAddrs[index] != 0 ? canonicalAddrs[index] : rawAddrs[index]
                                    }
                                    guard address != 0 else { continue }
                                    var frame: [String: TraceraJSONValue] = [
                                        "instructionAddress": .string("0x\(String(address, radix: 16))"),
                                    ]
                                    if !frameImageId.isEmpty {
                                        frame["imageId"] = .string(frameImageId)
                                        if let loadAddr {
                                            frame["imageAddress"] = .string(loadAddr)
                                        }
                                    }
                                    frames.append(frame)
                                }
                            }
                        }
                    }
                }
            }
        }
        if frames.isEmpty {
            let loadAddr = !imageId.isEmpty ? imageAddressById[imageId] : nil
            let pc: UInt64
            if loadAddr != nil {
                pc = record.program_counter != 0 ? record.program_counter : record.canonical_program_counter
            } else {
                pc = record.canonical_program_counter != 0 ? record.canonical_program_counter : record.program_counter
            }
            if pc != 0 {
                var frame: [String: TraceraJSONValue] = [
                    "instructionAddress": .string("0x\(String(pc, radix: 16))"),
                ]
                if !imageId.isEmpty {
                    frame["imageId"] = .string(imageId)
                    if let loadAddr {
                        frame["imageAddress"] = .string(loadAddr)
                    }
                }
                frames.append(frame)
            }
        }

        let committed = commitCrashRecoveryOnStorageQueue(
            errorName: name.traceraTrimmed.isEmpty ? "NSException" : name,
            message: reason.isEmpty ? "Previous process terminated by NSException" : reason,
            mechanism: "ns_exception",
            stack: "NSException \(name): \(reason)",
            frames: frames,
            crashReportId: resolvedReportId,
            occurredAt: record.occurred_at_ms > 0 ? Int64(record.occurred_at_ms) : TraceraClock.now,
            sidecar: sidecar
        )
        // Crash-safe recovery: ONLY truncate/unlink pending exception artifact AFTER SQLite WAL COMMIT succeeds.
        if committed {
            crashHandlerLock.withLock { _ = tracera_exception_acknowledge() }
        }
    }

    private func effectiveCollection(at now: Int64) -> TraceraEffectiveCollection {
        lock.withLock {
            let remote = (remoteCollectionPolicy?.expiresAt ?? 0) > now ? remoteCollectionPolicy : nil
            let locked: (Int) -> Bool = { (self.localLocks & $0) == $0 }
            let basePerformance = locked(1 << 0) || remote == nil ? options.collection.basePerformanceEnabled ?? true : remote!.basePerformanceEnabled
            let network = locked(1 << 1) || remote == nil ? options.collection.networkEnabled ?? true : remote!.networkEnabled
            let error = locked(1 << 2) || remote == nil ? options.collection.errorEnabled ?? true : remote!.errorEnabled
            let custom = locked(1 << 3) || remote == nil ? options.collection.behaviorCustomEnabled ?? true : remote!.behaviorCustomEnabled
            let rate = locked(1 << 4) || remote == nil ? options.collection.detailSessionSampleRate ?? 1 : remote!.detailSessionSampleRate
            let pagePrefixes = locked(1 << 5) || remote == nil ? localIgnoredPageURLPrefixes : remote!.ignoredPageURLPrefixes
            let prefixes = locked(1 << 6) || remote == nil ? localIgnoredHTTPURLPrefixes : remote!.ignoredHTTPURLPrefixes
            let errorPatterns = locked(1 << 10) || remote == nil ? localIgnoredErrorPatterns : remote!.ignoredErrorPatterns
            return TraceraEffectiveCollection(
                basePerformanceEnabled: basePerformance,
                networkEnabled: network,
                errorEnabled: error,
                behaviorCustomEnabled: custom,
                ignoredPageURLPrefixes: pagePrefixes,
                ignoredHTTPURLPrefixes: prefixes,
                ignoredErrorPatterns: errorPatterns,
                nextDetailSessionSampleRate: rate,
                state: TraceraCollectionPolicyState(
                    appliedRevision: remote?.revision ?? 0,
                    detailSessionSelected: detailSessionSelected,
                    detailSessionSampleRate: detailSessionSampleRate,
                    localLocks: localLocks
                )
            )
        }
    }

    private func applyRemoteCollectionPolicy(_ policy: TraceraRemoteCollectionPolicy) {
        lock.withLock {
            let now = TraceraClock.now
            guard policy.expiresAt > now else { return }
            if let current = remoteCollectionPolicy, current.expiresAt > now, current.revision > policy.revision { return }
            remoteCollectionPolicy = policy
        }
    }

    private static func resolveBuild(options: TraceraOptions, images: [TraceraNativeBinaryImage]) -> TraceraBuildIdentity? {
        let primaryBinaryImages = images.first.map { [$0] }
        if let build = options.build {
            return TraceraBuildIdentity(
                applicationId: build.applicationId,
                applicationVersion: build.applicationVersion,
                buildNumber: build.buildNumber,
                debugArtifactId: build.debugArtifactId ?? options.debugArtifactId ?? Self.debugArtifactId(
                    applicationId: build.applicationId,
                    applicationVersion: build.applicationVersion,
                    buildNumber: build.buildNumber
                ),
                mappingId: build.mappingId,
                nativeArchitecture: build.nativeArchitecture ?? Self.nativeArchitecture,
                imageIds: build.imageIds ?? Self.mainImageId.map { [$0] },
                binaryImages: build.binaryImages ?? primaryBinaryImages
            )
        }
        guard let identifier = Bundle.main.bundleIdentifier else { return nil }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let number = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
        return TraceraBuildIdentity(
            applicationId: identifier,
            applicationVersion: version,
            buildNumber: number,
            debugArtifactId: options.debugArtifactId ?? Self.debugArtifactId(applicationId: identifier, applicationVersion: version, buildNumber: number),
            mappingId: nil,
            nativeArchitecture: Self.nativeArchitecture,
            imageIds: Self.mainImageId.map { [$0] },
            binaryImages: primaryBinaryImages
        )
    }

    private func buildCrashSidecarSnapshot() -> TraceraCrashSidecar {
        let collection = effectiveCollection(at: TraceraClock.now)
        return lock.withLock {
            let build = processBuild
            return TraceraCrashSidecar(
                crashReportId: crashReportId,
                clientId: clientId,
                sessionId: sessionId,
                userId: userId,
                userName: userName,
                appVersion: options.appVersion ?? build?.applicationVersion ?? (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String),
                environment: options.environment,
                networkType: networkType,
                tags: tags.isEmpty ? nil : tags,
                collectionPolicy: collection.state,
                build: build,
                binaryImages: initialBinaryImages.isEmpty ? build?.binaryImages : initialBinaryImages
            )
        }
    }

    private func schedulePersistCrashSidecar() {
        guard lock.withLock({ !closed && !optedOut }) else { return }
        let sidecar = buildCrashSidecarSnapshot()
        let file = crashSidecarFile
        storageQueue.async { [weak self] in
            guard let self, !self.lock.withLock({ self.closed || self.optedOut }) else { return }
            Self.writeCrashSidecar(sidecar, to: file)
        }
    }

    private static func writeCrashSidecar(_ sidecar: TraceraCrashSidecar, to file: URL) {
        guard let bytes = try? JSONEncoder().encode(sidecar) else { return }
        do {
            try bytes.write(to: file, options: .atomic)
            try protectStorageFile(file)
        } catch {}
    }

    private static func loadCrashSidecar(file: URL) -> TraceraCrashSidecar? {
        guard let facts = try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]),
              facts.isRegularFile == true,
              facts.isSymbolicLink != true,
              let size = facts.fileSize,
              size > 0,
              size <= 512 * 1_024,
              let bytes = try? Data(contentsOf: file),
              let sidecar = try? JSONDecoder().decode(TraceraCrashSidecar.self, from: bytes) else {
            return nil
        }
        return sidecar
    }

    private func recordDiagnostic(_ code: String, message: String? = nil) {
        lock.withLock {
            guard diagnostics[code] != nil || diagnostics.count < 64 else { return }
            let current = diagnostics[code]
            diagnostics[code] = (min(Int.max, (current?.count ?? 0) + 1), message.map { $0.traceraPrefix(300) } ?? current?.message)
        }
    }

    private static func defaultOutboxDirectory() throws -> URL {
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        return base.appendingPathComponent("io.tracera.sdk", isDirectory: true)
    }

    private static func protectStorageDirectory(_ input: URL) throws {
        try FileManager.default.createDirectory(
            at: input,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: input.path)
        var url = input
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        #if os(iOS) || os(tvOS) || os(watchOS)
        try FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: input.path
        )
        #endif
    }

    private static func protectStorageFile(_ input: URL) throws {
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: input.path)
        var url = input
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        #if os(iOS) || os(tvOS) || os(watchOS)
        try FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: input.path
        )
        #endif
    }

    private static func deviceSnapshot() -> TraceraDeviceSnapshot {
        var value = utsname()
        let machineCapacity = MemoryLayout.size(ofValue: value.machine)
        let model: String? = uname(&value) == 0
            ? withUnsafePointer(to: &value.machine) { pointer in
                pointer.withMemoryRebound(to: CChar.self, capacity: machineCapacity) {
                    String(cString: $0)
                }
            }
            : nil
        #if canImport(UIKit)
        let type = "mobile"
        let nativeBounds = UIScreen.main.nativeBounds
        let screenWidth: Int? = Int(nativeBounds.width.rounded())
        let screenHeight: Int? = Int(nativeBounds.height.rounded())
        #else
        let type = "desktop"
        let screenWidth: Int? = nil
        let screenHeight: Int? = nil
        #endif
        return TraceraDeviceSnapshot(
            type: type,
            model: model.map { $0.traceraPrefix(120) },
            os: ProcessInfo.processInfo.operatingSystemVersionString.traceraPrefix(120),
            screenWidth: screenWidth,
            screenHeight: screenHeight
        )
    }

    private static func loadClientId(directory: URL) throws -> String {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let file = directory.appendingPathComponent("client-id")
        if let facts = try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]),
           facts.isRegularFile == true,
           facts.isSymbolicLink != true,
           let size = facts.fileSize,
           size > 0,
           size <= 128,
           let value = try? String(contentsOf: file, encoding: .utf8),
           value.range(of: #"^client-[A-Za-z0-9_-]{8,120}$"#, options: .regularExpression) != nil {
            try protectStorageFile(file)
            return value
        }
        let value = "client-\(UUID().uuidString.lowercased())"
        try Data(value.utf8).write(to: file, options: .atomic)
        try protectStorageFile(file)
        return value
    }

    private static func sessionStorageKey(scope: String) -> String {
        let digest = SHA256.hash(data: Data(scope.utf8))
        return "tracera.session.v1." + digest.prefix(20).map { String(format: "%02x", $0) }.joined()
    }

    private static func loadStoredSession(file: URL, idleTimeoutMs: Int64, now: Int64) -> TraceraStoredSession? {
        guard let facts = try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]),
              facts.isRegularFile == true,
              facts.isSymbolicLink != true,
              let size = facts.fileSize,
              size > 0,
              size <= 4_096,
              let bytes = try? Data(contentsOf: file),
              let value = try? JSONDecoder().decode(TraceraStoredSession.self, from: bytes),
              value.id.range(of: #"^session-[A-Za-z0-9_-]{8,120}$"#, options: .regularExpression) != nil,
              value.startedAt > 0,
              value.lastActivityAt >= value.startedAt,
              now >= value.lastActivityAt,
              now - value.lastActivityAt < idleTimeoutMs,
              now - value.startedAt < sessionAbsoluteTimeoutMs,
              value.detailSessionSampleRate.isFinite,
              (0 ... 1).contains(value.detailSessionSampleRate)
        else { return nil }
        return value
    }

    private func persistSessionLocked(now: Int64, force: Bool) {
        guard !optedOut, let file = sessionFile else { return }
        if !force, lastSessionPersistAt > 0, now >= lastSessionPersistAt, now - lastSessionPersistAt < Self.sessionPersistThrottleMs {
            return
        }
        lastSessionPersistAt = now
        let value = TraceraStoredSession(
            id: sessionId,
            startedAt: sessionStartedAt,
            lastActivityAt: lastActivityAt,
            detailSessionSelected: detailSessionSelected,
            detailSessionSampleRate: detailSessionSampleRate
        )
        storageQueue.async {
            guard let bytes = try? JSONEncoder().encode(value) else { return }
            do {
                try bytes.write(to: file, options: .atomic)
                try Self.protectStorageFile(file)
            } catch {}
        }
    }

    private func ensureSession() {
        let expiredAt = lock.withLock { () -> Int64? in
            // Read under the lock: a reading that waited for it would look like the clock went back.
            let at = TraceraClock.now
            guard !closed, !rotatingSession, !optedOut else { return nil }
            let value = at < lastActivityAt || at - lastActivityAt >= options.sessionIdleTimeoutMs || at - sessionStartedAt >= Self.sessionAbsoluteTimeoutMs
            if !value {
                lastActivityAt = at
                persistSessionLocked(now: at, force: false)
            }
            return value ? at : nil
        }
        if let expiredAt { rotateSession(at: expiredAt) }
    }

    private func schedulePersistBreadcrumbs(_ items: [TraceraBreadcrumb]) {
        let file = breadcrumbsFile
        breadcrumbQueue.async { [weak self] in
            guard let self, !self.lock.withLock({ self.optedOut }), let bytes = try? JSONEncoder().encode(items) else { return }
            do {
                try bytes.write(to: file, options: .atomic)
                try Self.protectStorageFile(file)
            } catch {}
        }
    }

    private static func loadBreadcrumbs(file: URL) -> [TraceraBreadcrumb] {
        guard let bytes = try? Data(contentsOf: file),
              bytes.count <= 64 * 1_024,
              let items = try? JSONDecoder().decode([TraceraBreadcrumb].self, from: bytes) else {
            return []
        }
        return Array(items.suffix(30))
    }

    private func allowErrorByRateLimit(key: String, now: Int64) -> Bool {
        lock.withLock {
            let cutoff = now - 60_000
            errorRateGlobalWindow = errorRateGlobalWindow.filter { $0 >= cutoff }
            if errorRateGlobalWindow.count >= 30 { return false }
            var bucket = (errorRateWindowByKey[key] ?? []).filter { $0 >= cutoff }
            if bucket.count >= 5 { return false }
            bucket.append(now)
            errorRateWindowByKey[key] = bucket
            if errorRateWindowByKey.count > 128 {
                errorRateWindowByKey = errorRateWindowByKey.filter { !$0.value.filter({ $0 >= cutoff }).isEmpty }
            }
            errorRateGlobalWindow.append(now)
            return true
        }
    }

    private static func matchesIgnoredErrorPattern(errorName: String, message: String, patterns: [String]) -> Bool {
        let haystack = "\(errorName): \(message)".lowercased()
        for raw in patterns {
            let pattern = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !pattern.isEmpty && haystack.contains(pattern) {
                return true
            }
        }
        return false
    }

    private func rotateSession(at: Int64, switchingTo user: (id: String?, name: String?)? = nil) {
        let rotation = lock.withLock { () -> (String?, String?, String?, Int64)? in
            guard !closed else { return nil }
            if rotatingSession {
                if let user { pendingUser = user }
                return nil
            }
            rotatingSession = true
            return (
                view?.name,
                view?.pageIdentity?.name,
                view?.screenId,
                min(at, min(lastActivityAt + options.sessionIdleTimeoutMs, sessionStartedAt + Self.sessionAbsoluteTimeoutMs))
            )
        }
        guard let rotation else { return }
        defer {
            // A user change that arrived during the rotation still takes effect.
            let pending = lock.withLock { () -> (id: String?, name: String?)? in
                rotatingSession = false
                defer { pendingUser = nil }
                return pendingUser
            }
            if let pending { setUser(id: pending.id, name: pending.name) }
        }
        if rotation.0 != nil { _ = screenEnd(reason: "session_reset", at: rotation.3) }
        let nextRate = effectiveCollection(at: at).nextDetailSessionSampleRate
        let nextCrashReportId = lock.withLock { () -> String in
            if let user {
                userId = user.id
                userName = user.name
                breadcrumbs.removeAll()
                errorRateWindowByKey.removeAll()
                errorRateGlobalWindow.removeAll()
            }
            sessionId = "session-\(UUID().uuidString.lowercased())"
            sessionStartedAt = at
            lastActivityAt = at
            detailSessionSampleRate = nextRate
            detailSessionSelected = Self.selectDetailSession(sessionId: sessionId, sampleRate: nextRate)
            crashReportId = "crash-\(UUID().uuidString.lowercased())"
            if !optedOut { persistSessionLocked(now: at, force: true) }
            return crashReportId
        }
        tracera_crash_set_report_id(nextCrashReportId)
        if !lock.withLock({ optedOut }) {
            schedulePersistCrashSidecar()
        }
        if let screen = rotation.0 { _ = openScreen(screen, name: rotation.1, at: at, screenId: rotation.2) }
    }

    private static func validIdentityText(_ value: String, maximum: Int) -> Bool {
        !value.isEmpty && value == value.traceraTrimmed && value.traceraLength <= maximum && !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f })
    }

    private static func validTags(_ value: [String: TraceraJSONValue]) -> Bool {
        let envelope = TraceraCollectEnvelope(
            meta: TraceraCollectMeta(
                sentAt: TraceraClock.now,
                sdkName: "tracera-apple",
                sdkVersion: TRACERA_APPLE_SDK_VERSION,
                runtimePlatform: "ios",
                sessionId: "session-validation",
                clientId: "client-validation",
                tags: value.isEmpty ? nil : value
            ),
            events: [TraceraEvent(type: "custom", name: "configuration_check", data: [:])],
            delivery: nil
        )
        return (try? TraceraProtocolValidator.validateCollect(data: JSONEncoder().encode(envelope))) != nil
    }

    static func normalizeServerURL(_ url: URL) -> URL? {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              ["http", "https"].contains(components.scheme?.lowercased() ?? ""),
              components.host != nil,
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil else {
            return nil
        }
        let rawPath = components.path
        guard !rawPath.contains("//") else { return nil }
        let trimmed = rawPath.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        if trimmed == "/api" || trimmed.hasSuffix("/api") {
            components.path = trimmed
        } else {
            components.path = trimmed.isEmpty ? "/api" : "\(trimmed)/api"
        }
        return components.url
    }

    private static func sanitize(url: URL) -> String? {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false), ["http", "https"].contains(components.scheme?.lowercased() ?? "") else { return nil }
        components.user = nil
        components.password = nil
        components.query = nil
        components.fragment = nil
        return components.url?.absoluteString
    }

    private static func validClassificationText(_ value: String?, maximum: Int) -> Bool {
        guard let value else { return true }
        return !value.isEmpty && value.traceraLength <= maximum && value.isTraceraTrimmed && !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f })
    }

    private static func isSameOrChildURL(_ value: String, of base: String) -> Bool {
        let canonical = base.hasSuffix("/") ? String(base.dropLast()) : base
        return value == canonical || value.hasPrefix("\(canonical)/")
    }

    private static func correlation(_ value: String?) -> String? {
        guard validClassificationText(value, maximum: 300) else { return nil }
        return value
    }

    private static func traceId(traceparent: String?) -> String? {
        guard let traceparent else { return nil }
        let pattern = #"^00-([0-9a-fA-F]{32})-[0-9a-fA-F]{16}-[0-9a-fA-F]{2}(?:-.*)?$"#
        guard let expression = try? NSRegularExpression(pattern: pattern),
              let match = expression.firstMatch(in: traceparent, range: NSRange(traceparent.startIndex..., in: traceparent)),
              let range = Range(match.range(at: 1), in: traceparent) else { return nil }
        let value = String(traceparent[range]).lowercased()
        return value.allSatisfy { $0 == "0" } ? nil : value
    }

    private static func selectDetailSession(sessionId: String, sampleRate: Double) -> Bool {
        if sampleRate <= 0 { return false }
        if sampleRate >= 1 { return true }
        let digest = SHA256.hash(data: Data(sessionId.utf8))
        let bucket = digest.prefix(8).reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
        return Double(bucket >> 11) / 9_007_199_254_740_992 < sampleRate
    }

    static func debugArtifactId(applicationId: String, applicationVersion: String, buildNumber: String) -> String {
        let input = Data("tracera-debug-v1\0\(applicationId)\0\(applicationVersion)\0\(buildNumber)".utf8)
        return "debug-" + SHA256.hash(data: input).prefix(20).map { String(format: "%02x", $0) }.joined()
    }

    private static var nativeArchitecture: String {
        #if arch(arm64)
        return "arm64"
        #elseif arch(x86_64)
        return "x86_64"
        #elseif arch(arm)
        return "arm"
        #elseif arch(i386)
        return "i386"
        #else
        return "unknown"
        #endif
    }

    private static var mainImageId: String? {
        var value = [CChar](repeating: 0, count: 40)
        let result = value.withUnsafeMutableBufferPointer { buffer in
            tracera_crash_main_image_id(buffer.baseAddress, UInt32(buffer.count))
        }
        guard result == 0 else { return nil }
        let identifier = String(cString: value)
        return identifier.isEmpty ? nil : identifier
    }

    static func collectBinaryImages(limit: Int = Int(TRACERA_CRASH_MAX_IMAGES)) -> [TraceraNativeBinaryImage] {
        let capped = max(0, min(limit, Int(TRACERA_CRASH_MAX_IMAGES)))
        guard capped > 0 else { return [] }
        var buffer = [tracera_binary_image](repeating: tracera_binary_image(), count: capped)
        let count = Int(buffer.withUnsafeMutableBufferPointer { ptr in
            tracera_crash_copy_binary_images(ptr.baseAddress, UInt32(capped))
        })
        guard count > 0 else { return [] }
        var images: [TraceraNativeBinaryImage] = []
        images.reserveCapacity(count)
        for index in 0 ..< min(count, capped) {
            var item = buffer[index]
            let uuid = withUnsafePointer(to: &item.uuid) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: 40) { String(cString: $0) }
            }
            guard !uuid.isEmpty else { continue }
            let arch = withUnsafePointer(to: &item.arch) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: 24) { String(cString: $0) }
            }
            let name = withUnsafePointer(to: &item.name) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: 128) { String(cString: $0) }
            }
            images.append(TraceraNativeBinaryImage(
                imageId: uuid,
                arch: arch.isEmpty ? nil : arch,
                name: name.isEmpty ? nil : name,
                loadAddress: item.load_address > 0 ? "0x\(String(item.load_address, radix: 16))" : nil,
                sizeBytes: item.size_bytes > 0 ? Int64(item.size_bytes) : nil,
                uuid: uuid
            ))
        }
        return images
    }
}

private extension NSLock {
    func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock()
        defer { unlock() }
        return try body()
    }
}
