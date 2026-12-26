import Foundation
import XCTest
#if SWIFT_PACKAGE
import CTraceraCrash
#endif
#if canImport(SwiftUI)
import SwiftUI
#endif
#if canImport(UIKit)
import UIKit
#endif
@testable import Tracera

private final class ReceiptTransport: TraceraTransport, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var envelopes: [TraceraCollectEnvelope] = []
    var acceptedLimit = Int.max
    var behaviorCustomEnabled = true
    var sendDelayNanoseconds: UInt64 = 0
    private var sendHook: (() -> Void)?
    var onSend: (() -> Void)? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return sendHook
        }
        set {
            lock.lock()
            sendHook = newValue
            lock.unlock()
        }
    }

    func send(envelope: TraceraCollectEnvelope) async throws -> TraceraDurableCollectSuccess {
        record(envelope)?()
        if sendDelayNanoseconds > 0 {
            try await Task.sleep(nanoseconds: sendDelayNanoseconds)
        }
        return TraceraDurableCollectSuccess(
            receipt: TraceraDeliveryReceipt(
                schemaVersion: 1,
                batchId: envelope.delivery!.batchId,
                acceptedEventIds: Array(envelope.events.map(\.eventId).prefix(acceptedLimit))
            ),
            collectionPolicy: TraceraRemoteCollectionPolicy(
                revision: 1,
                expiresAt: TraceraClock.now + 60_000,
                basePerformanceEnabled: true,
                networkEnabled: true,
                errorEnabled: true,
                behaviorCustomEnabled: behaviorCustomEnabled,
                detailSessionSampleRate: 1,
                ignoredPageURLPrefixes: [],
                ignoredHTTPURLPrefixes: []
            )
        )
    }

    private func record(_ envelope: TraceraCollectEnvelope) -> (() -> Void)? {
        lock.lock()
        defer { lock.unlock() }
        envelopes.append(envelope)
        defer { sendHook = nil }
        return sendHook
    }
}

private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    static let lock = NSLock()
    static var responseStatus = 204
    static var responseHeaders: [String: String] = [:]
    static var responseBody = Data()

    static func configure(status: Int, headers: [String: String], body: Data) {
        lock.lock()
        responseStatus = status
        responseHeaders = headers
        responseBody = body
        lock.unlock()
    }

    override class func canInit(with _: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.lock()
        let state = (Self.responseStatus, Self.responseHeaders, Self.responseBody)
        Self.lock.unlock()
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: state.0,
            httpVersion: "HTTP/1.1",
            headerFields: state.1
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: state.2)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class TraceraTests: XCTestCase {
    func testConcurrentFlushWaitsForTheActiveDrain() async throws {
        let transport = ReceiptTransport()
        transport.sendDelayNanoseconds = 100_000_000
        let started = expectation(description: "first delivery started")
        transport.onSend = { started.fulfill() }
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        let first = Task { await client.flush() }
        await fulfillment(of: [started], timeout: 1)
        XCTAssertNotNil(client.captureEvent(name: "captured_while_flushing"))

        await client.flush()

        XCTAssertTrue(
            transport.envelopes.flatMap(\.events).contains(where: {
                $0.name == "captured_while_flushing"
            })
        )
        await first.value
        await client.close()
    }

    func testURLSessionIntegrationPreservesResponseAndCapturesNetworkFact() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        StubURLProtocol.configure(
            status: 204,
            headers: ["x-request-id": "apple-request"],
            body: Data("ok".utf8)
        )
        let session = TraceraURLSession(client: client, configuration: configuration)
        let (data, response) = try await session.data(
            for: URLRequest(url: URL(string: "https://business.test/orders?token=hidden")!)
        )
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "ok")
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        await client.flush()
        let event = try XCTUnwrap(
            transport.envelopes.flatMap(\.events).first(where: { $0.name == "http" })
        )
        XCTAssertEqual(event.data["url"], .string("https://business.test/orders"))
        XCTAssertEqual(event.data["requestId"], .string("apple-request"))
        session.invalidateAndCancel()
        await client.close()
    }

    func testNetworkTypeIsFrozenAtCaptureTime() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        client.updateNetworkType("WiFi")
        let span = try XCTUnwrap(
            client.beginHTTPRequest(url: URL(string: "https://business.test/orders")!)
        )
        client.updateNetworkType("Cellular")
        _ = client.finishHTTPRequest(span, status: 200)
        await client.flush()
        let envelope = try XCTUnwrap(
            transport.envelopes.first(where: { $0.events.contains(where: { $0.name == "http" }) })
        )
        XCTAssertEqual(envelope.meta.networkType, "wifi")
        await client.close()
    }

    func testHangMonitorStartAndStopAreIdempotent() {
        let callback = expectation(description: "no hang while main queue is responsive")
        callback.isInverted = true
        let monitor = TraceraHangMonitor { _, _ in callback.fulfill() }
        monitor.start()
        monitor.start()
        monitor.stop()
        monitor.stop()
        wait(for: [callback], timeout: 0.1)
    }

    func testDebugArtifactIdentityMatchesTheCrossLanguageContract() {
        XCTAssertEqual(
            TraceraClient.debugArtifactId(
                applicationId: "io.tracera.test",
                applicationVersion: "1.0.0",
                buildNumber: "42"
            ),
            "debug-20ce1e59a5558784d3a19f9306eff82713b3913e"
        )
    }

    func testValidatedRemoteCollectionPolicyAppliesOnlyToUnlockedCategories() async throws {
        let transport = ReceiptTransport()
        transport.behaviorCustomEnabled = false
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1", buildNumber: "1"),
                outboxDirectory: try temporaryDirectory(),
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        await client.flush()
        XCTAssertNil(client.captureEvent(name: "remote_disabled"))
        await client.close()
    }

    private func temporaryDirectory() throws -> URL {
        let value = FileManager.default.temporaryDirectory.appendingPathComponent("tracera-apple-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: value, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: value) }
        return value
    }

    private func context() -> TraceraEventContext {
        TraceraEventContext(clientId: "client-test", sessionId: "session-test", build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1", buildNumber: "1", debugArtifactId: "debug-test"))
    }

    func testOutboxKeepsStableIdsPartialReceiptAndRetryBackoff() throws {
        let directory = try temporaryDirectory()
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path)
        let outbox = try TraceraOutbox(directory: directory)
        let permissions = try FileManager.default.attributesOfItem(atPath: directory.path)[.posixPermissions] as? NSNumber
        XCTAssertEqual(permissions?.intValue, 0o700)
        let first = TraceraEvent(eventId: "event-first", timestamp: 1_000, type: "custom", name: "first", data: [:])
        let second = TraceraEvent(eventId: "event-second", timestamp: 2_000, type: "custom", name: "second", data: [:])
        XCTAssertTrue(try outbox.enqueue(first, context: context(), critical: false, now: 1_000))
        XCTAssertTrue(try outbox.enqueue(second, context: context(), critical: false, now: 2_000))
        XCTAssertEqual(try outbox.due(now: 2_000).map(\.event.eventId), ["event-first", "event-second"])
        try outbox.acknowledge(eventIds: ["event-first"])
        try outbox.markFailed(eventIds: ["event-second"], now: 2_000, jitter: 0)
        XCTAssertTrue(try outbox.due(now: 61_999).isEmpty)
        XCTAssertEqual(try outbox.due(now: 62_000).first?.event.eventId, "event-second")
    }

    func testCloseIsIdempotentAndReleasesTheProcessClient() async throws {
        let first = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: ReceiptTransport()
        )
        await first.close()
        await first.close()

        let second = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: ReceiptTransport()
        )
        XCTAssertNotNil(second.captureEvent(name: "after_reinitialize"))
        await second.close()
    }

    func testInvalidIdentityConfigurationFailsBeforeOwningTheProcessClient() async throws {
        XCTAssertThrowsError(try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                environment: " invalid",
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: ReceiptTransport()
        ))

        let valid = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: ReceiptTransport()
        )
        await valid.close()
    }

    func testInvalidIdentityUpdatesDoNotPoisonLaterFacts() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        client.setUser(id: " invalid")
        client.setTags([" invalid": .string("value")])
        XCTAssertNotNil(client.captureEvent(name: "after_invalid_identity"))
        await client.flush()

        XCTAssertTrue(transport.envelopes.flatMap(\.events).contains(where: { $0.name == "after_invalid_identity" }))
        XCTAssertEqual(client.diagnosticSnapshot().first(where: { $0.code == "USER_ID_REJECTED" })?.count, 1)
        XCTAssertEqual(client.diagnosticSnapshot().first(where: { $0.code == "TAGS_REJECTED" })?.count, 1)
        await client.close()
    }

    func testBusinessUserIdentityIsFrozenAtomicallyAtCaptureTime() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        client.setUser(id: "user-1", name: "Example User")
        XCTAssertNotNil(client.captureEvent(name: "identified_event"))
        client.setUser(id: nil, name: nil)
        XCTAssertNotNil(client.captureEvent(name: "anonymous_event"))
        await client.flush()

        let identified = transport.envelopes.first(where: {
            $0.events.contains(where: { $0.name == "identified_event" })
        })
        let anonymous = transport.envelopes.first(where: {
            $0.events.contains(where: { $0.name == "anonymous_event" })
        })
        XCTAssertEqual(identified?.meta.userId, "user-1")
        XCTAssertEqual(identified?.meta.userName, "Example User")
        XCTAssertNil(anonymous?.meta.userId)
        XCTAssertNil(anonymous?.meta.userName)
        await client.close()
    }

    func testSessionResetKeepsQueuedCaptureTimeIdentity() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        XCTAssertNotNil(client.captureEvent(name: "before_reset"))
        client.resetSession()
        XCTAssertNotNil(client.captureEvent(name: "after_reset"))
        await client.flush()

        let before = try XCTUnwrap(transport.envelopes.first(where: {
            $0.events.contains(where: { $0.name == "before_reset" })
        }))
        let after = try XCTUnwrap(transport.envelopes.first(where: {
            $0.events.contains(where: { $0.name == "after_reset" })
        }))
        XCTAssertNotEqual(before.meta.sessionId, after.meta.sessionId)
        await client.close()
    }

    func testFlushDrainsAllCaptureTimeContextsWithinTheBatchLimit() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                batchMaxEvents: 2,
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        XCTAssertNotNil(client.captureEvent(name: "first"))
        client.resetSession()
        XCTAssertNotNil(client.captureEvent(name: "second"))
        await client.flush()

        XCTAssertTrue(transport.envelopes.allSatisfy { $0.events.count <= 2 })
        XCTAssertTrue(transport.envelopes.flatMap(\.events).contains(where: { $0.name == "first" }))
        XCTAssertTrue(transport.envelopes.flatMap(\.events).contains(where: { $0.name == "second" }))
        await client.close()
    }

    func testFlushSplitsAValidEventSetAtTheCollectByteBoundary() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                requestExtensions: Dictionary(uniqueKeysWithValues: (0 ..< 4).map {
                    ("deployment\($0)", TraceraJSONValue.string(String(repeating: "d", count: 3_500)))
                }),
                outboxDirectory: try temporaryDirectory(),
                batchMaxEvents: 100,
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        let data = Dictionary(uniqueKeysWithValues: (0 ..< 16).map {
            ("field\($0)", TraceraJSONValue.string(String(repeating: "x", count: 3_500)))
        })
        for index in 0 ..< 5 {
            XCTAssertNotNil(client.captureEvent(name: "large_\(index)", data: data))
        }

        await client.flush()

        XCTAssertGreaterThan(transport.envelopes.count, 1)
        XCTAssertEqual(
            transport.envelopes.flatMap(\.events).filter { $0.name.hasPrefix("large_") }.count,
            5
        )
        for envelope in transport.envelopes {
            XCTAssertNoThrow(try TraceraProtocolValidator.validateCollect(data: JSONEncoder().encode(envelope)))
            XCTAssertEqual(envelope.extensions?.count, 4)
        }
        await client.close()
    }

    func testOversizedRequestExtensionsFailBeforeOwningTheProcessClient() throws {
        let extensions = Dictionary(uniqueKeysWithValues: (0 ..< 5).map {
            ("part\($0)", TraceraJSONValue.string(String(repeating: "x", count: 3_900)))
        })
        XCTAssertThrowsError(try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                requestExtensions: extensions,
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: ReceiptTransport()
        ))
    }

    func testPeriodicFlushAndCloseReleaseTheDeliveryTimer() async throws {
        let delivered = expectation(description: "periodic delivery")
        let transport = ReceiptTransport()
        transport.onSend = { delivered.fulfill() }
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                flushIntervalMs: 1_000,
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        await fulfillment(of: [delivered], timeout: 2)
        await client.close()
    }

    func testOutboxGzipAndOptOutAndUserSessionRotation() async throws {
        let directory = try temporaryDirectory()
        let rawPayload = Data(repeating: 0x61, count: 4_096)
        let compressed = traceraTryGzipCompress(rawPayload)
        XCTAssertNotNil(compressed)
        XCTAssertLessThan(compressed?.count ?? Int.max, rawPayload.count)

        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.example/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: directory,
                enableLifecycleIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false,
                initialOptOut: true
            ),
            transport: transport
        )
        XCTAssertTrue(client.isOptedOut())
        XCTAssertNil(client.captureEvent(name: "blocked_while_opted_out"))
        client.optIn()
        XCTAssertFalse(client.isOptedOut())

        client.addBreadcrumb(category: "custom", message: "before-login")
        client.setUser(id: "user-a", name: "Alice")
        _ = client.capture(error: NSError(domain: "Test", code: 1), fingerprint: ["apple", "fp"])
        await client.flush()
        let firstEnvelope = transport.envelopes.first
        let firstSession = firstEnvelope?.meta.sessionId
        XCTAssertNotNil(firstSession)
        let errEvent = firstEnvelope?.events.first(where: { $0.type == "error" })
        XCTAssertNotNil(errEvent?.data["breadcrumbs"])
        XCTAssertNotNil(errEvent?.data["fingerprint"])

        client.clearUser()
        _ = client.captureEvent(name: "after_logout")
        await client.flush()
        let secondSession = transport.envelopes.last?.meta.sessionId
        XCTAssertNotNil(secondSession)
        XCTAssertNotEqual(firstSession, secondSession)
        await client.close()
    }

    func testOutboxIsBoundedPrioritizesCriticalAndHasTerminalExpiry() throws {
        let outbox = try TraceraOutbox(directory: temporaryDirectory())
        let normal = TraceraEvent(eventId: "event-normal", timestamp: 1_000, type: "custom", name: "normal", data: [:])
        let critical = TraceraEvent(eventId: "event-critical", timestamp: 2_000, type: "error", name: "native_crash", data: [:])
        XCTAssertTrue(try outbox.enqueue(normal, context: context(), critical: false, now: 1_000))
        XCTAssertTrue(try outbox.enqueue(critical, context: context(), critical: true, now: 2_000))
        XCTAssertEqual(try outbox.due(now: 2_000).map(\.event.eventId), ["event-critical", "event-normal"])
        XCTAssertTrue(try outbox.enqueue(normal, context: context(), critical: false, now: 1_000))
        XCTAssertEqual(try outbox.count(now: 2_000), 2, "same event ID must replace, not duplicate")
        for attempt in 0 ..< TraceraOutbox.maxAttempts {
            try outbox.markFailed(eventIds: ["event-normal"], now: Int64(attempt) * 10_000, jitter: 0)
        }
        XCTAssertEqual(try outbox.count(now: 100_000), 1)
        XCTAssertTrue(try outbox.due(now: 2_000 + TraceraOutbox.criticalRetentionMs + 1).isEmpty)
        XCTAssertEqual(try outbox.count(now: 2_000 + TraceraOutbox.criticalRetentionMs + 1), 0)
        XCTAssertEqual(outbox.diagnosticSnapshot()["OUTBOX_TERMINAL_ATTEMPTS"], 1)
        XCTAssertEqual(outbox.diagnosticSnapshot()["OUTBOX_TERMINAL_EXPIRED"], 1)
    }

    func testClientFreezesNetworkContextAndDeletesOnlyReceiptAcceptedEvents() async throws {
        let directory = try temporaryDirectory()
        let transport = ReceiptTransport()
        transport.acceptedLimit = 1
        let options = TraceraOptions(
            serverURL: URL(string: "https://collector.test/api")!,
            authentication: .tracera(accessKey: "public-key"),
            build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1", buildNumber: "1", debugArtifactId: "debug-test"),
            outboxDirectory: directory,
            enableNetworkStatusIntegration: false,
            enableCrashIntegration: false,
            enableHangIntegration: false,
            checkRequest: { context in
                TraceraRequestClassification(outcome: "success", message: "accepted", requestId: context.requestId, traceId: context.traceId)
            }
        )
        let client = try TraceraClient(options: options, transport: transport)
        let base = TraceraClock.now - 2_000
        XCTAssertNotNil(client.beginHTTPRequest(url: URL(string: "https://collector.test/apiary/orders")!, at: base))
        _ = client.screenView("Start", at: base)
        let span = client.beginHTTPRequest(url: URL(string: "https://business.test/orders?token=hidden")!, at: base + 100)!
        _ = client.screenView("Complete", at: base + 1_000)
        _ = client.appStartPerformance(kind: "warm", durationMs: 12, at: base + 1_050)
        _ = client.finishHTTPRequest(
            span,
            status: 200,
            responseRequestId: "request-business",
            responseTraceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
            at: base + 1_100
        )
        await client.flush()
        XCTAssertEqual(transport.envelopes.count, 1)
        XCTAssertFalse(transport.envelopes[0].meta.deviceType?.isEmpty ?? true)
        XCTAssertFalse(transport.envelopes[0].meta.deviceModel?.isEmpty ?? true)
        XCTAssertFalse(transport.envelopes[0].meta.os?.isEmpty ?? true)
        XCTAssertTrue(transport.envelopes[0].events.contains(where: { $0.name == "http" }), "events=\(transport.envelopes[0].events.map(\.name)) diagnostics=\(client.diagnosticSnapshot())")
        let http = try XCTUnwrap(transport.envelopes[0].events.first(where: { $0.name == "http" }))
        XCTAssertEqual(http.route, "Start")
        XCTAssertEqual(http.data["url"], .string("https://business.test/orders"))
        XCTAssertEqual(http.data["outcomeSource"], .string("check_request"))
        XCTAssertEqual(http.data["outcomeMessage"], .string("accepted"))
        XCTAssertEqual(http.data["requestId"], .string("request-business"))
        XCTAssertEqual(http.data["traceId"], .string("0123456789abcdef0123456789abcdef"))
        let appStart = try XCTUnwrap(transport.envelopes[0].events.first(where: {
            $0.type == "performance" && $0.name == "app_start"
        }))
        XCTAssertNil(appStart.viewId)
        XCTAssertNil(appStart.route)
        await client.close()
    }

    func testOutboxUsesSQLiteWALAndDeferRetryNeverDeletesOnTransientFailures() throws {
        let directory = try temporaryDirectory()
        let outbox = try TraceraOutbox(directory: directory)
        XCTAssertEqual(outbox.journalMode(), "wal")

        let event = TraceraEvent(eventId: "event-transient", timestamp: 1_000, type: "custom", name: "keep_alive", data: [:])
        XCTAssertTrue(try outbox.enqueue(event, context: context(), critical: false, now: 1_000))

        // Simulate 25 consecutive transient errors (network / 429 / 503 / 403 SUSPENDED) well past maxAttempts (10)
        var clock: Int64 = 1_000
        for _ in 0 ..< 25 {
            try outbox.deferRetry(eventIds: ["event-transient"], now: clock, jitter: 0)
            clock += 1_000
        }
        XCTAssertEqual(try outbox.count(now: clock), 1, "transient failures must NEVER drop events")
        XCTAssertNil(outbox.diagnosticSnapshot()["OUTBOX_TERMINAL_ATTEMPTS"])

        // Item becomes due once backoff window passes and still has attempts == 0
        let due = try outbox.due(now: clock + 6 * 60 * 60 * 1_000)
        XCTAssertEqual(due.map(\.event.eventId), ["event-transient"])
        XCTAssertEqual(due.first?.attempts, 0)
        outbox.close()
    }

    func testTransportTransientErrorsPreserveOutboxWhile400And422CountAsTerminal() async throws {
        final class FailingTransport: TraceraTransport, @unchecked Sendable {
            private let lock = NSLock()
            var errorToThrow: Error
            var calls = 0
            init(_ error: Error) { errorToThrow = error }
            private func nextError() -> Error {
                lock.lock()
                defer { lock.unlock() }
                calls += 1
                return errorToThrow
            }
            func send(envelope: TraceraCollectEnvelope) async throws -> TraceraDurableCollectSuccess {
                throw nextError()
            }
        }

        // Verify isTerminalSchemaRejection classification
        XCTAssertTrue(TraceraTransportError.httpStatus(400).isTerminalSchemaRejection)
        XCTAssertTrue(TraceraTransportError.httpStatus(422).isTerminalSchemaRejection)
        XCTAssertFalse(TraceraTransportError.httpStatus(429).isTerminalSchemaRejection)
        XCTAssertFalse(TraceraTransportError.httpStatus(502).isTerminalSchemaRejection)
        XCTAssertFalse(TraceraTransportError.httpStatus(503).isTerminalSchemaRejection)
        XCTAssertFalse(TraceraTransportError.httpStatus(504).isTerminalSchemaRejection)
        XCTAssertFalse(TraceraTransportError.httpStatus(403).isTerminalSchemaRejection)
        XCTAssertFalse(TraceraTransportError.invalidResponse.isTerminalSchemaRejection)

        let directory = try temporaryDirectory()
        let transport = FailingTransport(TraceraTransportError.httpStatus(503))
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: directory,
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        let eventId = try XCTUnwrap(client.captureEvent(name: "survives_maintenance"))
        await client.flush()
        await client.close()

        let reopened = try TraceraOutbox(directory: directory.appendingPathComponent("outbox", isDirectory: true))
        let dueLater = try reopened.due(now: TraceraClock.now + 7 * 60 * 60 * 1_000)
        let recovered = try XCTUnwrap(dueLater.first(where: { $0.event.eventId == eventId }))
        XCTAssertEqual(recovered.attempts, 0, "503 maintenance must not increment deletion counter")
        reopened.close()
    }

    func testFourStateDeliveryReceiptAndTolerantReaderResponseValidation() throws {
        let payload: [String: Any] = [
            "success": true,
            "message": "",
            "code": "SUCCESS",
            "timestamp": 1_800_000_002_000,
            "requestId": "req-4state-1",
            "futureEnvelopeField": "ignored",
            "result": [
                "schemaVersion": 2,
                "futureResultField": 123,
                "collectionPolicy": [
                    "schemaVersion": 2,
                    "revision": 3,
                    "expiresAt": 1_800_003_600_000,
                    "basePerformanceEnabled": true,
                    "networkEnabled": true,
                    "errorEnabled": true,
                    "behaviorCustomEnabled": true,
                    "detailSessionSampleRate": 1,
                    "ignoredPageUrlPrefixes": [],
                    "ignoredHttpUrlPrefixes": [],
                    "futurePolicyFlag": true,
                ],
                "pluginControls": [:],
                "deliveryReceipt": [
                    "schemaVersion": 1,
                    "batchId": "batch-4state",
                    "acceptedEventIds": ["event-1"],
                    "duplicateEventIds": ["event-2"],
                    "skippedUnsupportedEventIds": ["event-3"],
                    "rejectedInvalidEventIds": ["event-4"],
                    "futureReceiptField": "ok",
                ],
            ],
        ]
        let data = try JSONSerialization.data(withJSONObject: payload)
        let parsed = try TraceraProtocolValidator.validateDurableCollectSuccessEnvelope(
            data: data,
            expectedBatchId: "batch-4state",
            requestedEventIds: ["event-1", "event-2", "event-3", "event-4", "event-5"]
        )
        XCTAssertEqual(parsed.receipt.acceptedEventIds, ["event-1"])
        XCTAssertEqual(parsed.receipt.duplicateEventIds, ["event-2"])
        XCTAssertEqual(parsed.receipt.skippedUnsupportedEventIds, ["event-3"])
        XCTAssertEqual(parsed.receipt.rejectedInvalidEventIds, ["event-4"])
        XCTAssertEqual(parsed.receipt.terminalEventIds, Set(["event-1", "event-2", "event-3", "event-4"]))
    }

    func testCrashSafeRecoveryRestoresPreFrozenSidecarAndUnlinksAfterSQLiteCommit() async throws {
        let directory = try temporaryDirectory()
        let images = TraceraClient.collectBinaryImages()
        XCTAssertFalse(images.isEmpty, "dyld binaryImages enumeration should return loaded Mach-O images")
        let firstImage = try XCTUnwrap(images.first)
        XCTAssertFalse(firstImage.imageId.isEmpty)
        XCTAssertNotNil(firstImage.uuid)
        XCTAssertNotNil(firstImage.arch)

        // Pre-write frozen crash sidecar from the simulated crashed process
        let crashedBuild = TraceraBuildIdentity(
            applicationId: "io.tracera.crashed",
            applicationVersion: "2.4.0",
            buildNumber: "240",
            debugArtifactId: "debug-crashed-240",
            nativeArchitecture: "arm64",
            imageIds: [firstImage.imageId],
            binaryImages: [firstImage]
        )
        let sidecar = TraceraCrashSidecar(
            crashReportId: "crash-frozen-report-001",
            clientId: "client-crashed-12345678",
            sessionId: "session-crashed-12345678",
            userId: "user-crashed-42",
            userName: "Crashed User",
            appVersion: "2.4.0",
            environment: "production",
            networkType: "wifi",
            tags: ["releaseChannel": .string("stable")],
            collectionPolicy: nil,
            build: crashedBuild,
            binaryImages: [firstImage]
        )
        let sidecarURL = directory.appendingPathComponent("crash-sidecar.json")
        try JSONEncoder().encode(sidecar).write(to: sidecarURL, options: .atomic)

        // Pre-write a binary pending-crash.bin record matching tracera_crash_record layout
        var record = tracera_crash_record()
        record.version = 5
        record.signal_number = SIGSEGV
        record.signal_code = 1
        record.frame_count = 2
        record.fault_address = 0xdeadbeef
        record.program_counter = 0x100004120
        record.canonical_program_counter = 0x100004120
        record.process_id = 9999
        record.occurred_at_ms = UInt64(TraceraClock.now - 5_000)
        withUnsafeMutablePointer(to: &record.image_id) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: 40) { dst in
                _ = firstImage.imageId.withCString { strncpy(dst, $0, 39) }
            }
        }
        withUnsafeMutablePointer(to: &record.crash_report_id) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: 64) { dst in
                _ = "crash-frozen-report-001".withCString { strncpy(dst, $0, 63) }
            }
        }
        record.frame_addresses.0 = 0x100004120
        record.frame_addresses.1 = 0x100004280
        record.frame_canonical_addresses.0 = 0x100004120
        record.frame_canonical_addresses.1 = 0x100004280
        withUnsafeMutablePointer(to: &record.frame_image_ids) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES) * 40) { dst in
                _ = firstImage.imageId.withCString { strncpy(dst, $0, 39) }
                _ = firstImage.imageId.withCString { strncpy(dst.advanced(by: 40), $0, 39) }
            }
        }
        let crashURL = directory.appendingPathComponent("pending-crash.bin")
        let recordData = withUnsafeBytes(of: &record) { Data($0) }
        try recordData.write(to: crashURL, options: .atomic)

        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                build: TraceraBuildIdentity(applicationId: "io.tracera.restarted", applicationVersion: "2.4.1", buildNumber: "241"),
                outboxDirectory: directory,
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: true,
                enableHangIntegration: false
            ),
            transport: transport
        )
        await client.flush()

        let crashEnvelope = try XCTUnwrap(transport.envelopes.first(where: {
            $0.events.contains(where: { $0.name == "native_crash" })
        }))
        XCTAssertEqual(crashEnvelope.meta.sessionId, "session-crashed-12345678")
        XCTAssertEqual(crashEnvelope.meta.userId, "user-crashed-42")
        XCTAssertEqual(crashEnvelope.meta.build?.applicationVersion, "2.4.0")

        let crashEvent = try XCTUnwrap(crashEnvelope.events.first(where: { $0.name == "native_crash" }))
        XCTAssertEqual(crashEvent.data["crashReportId"], .string("crash-frozen-report-001"))
        if case let .array(reportedImages)? = crashEvent.data["binaryImages"] {
            XCTAssertFalse(reportedImages.isEmpty)
        } else {
            XCTFail("expected binaryImages on recovered native_crash event")
        }
        if case let .array(threads)? = crashEvent.data["threads"],
           case let .object(mainThread)? = threads.first,
           case let .array(frames)? = mainThread["frames"] {
            XCTAssertEqual(frames.count, 2)
        } else {
            XCTFail("expected 2 recovered stack frames on native_crash event")
        }

        // Pending crash artifact must be truncated after SQLite WAL commit
        let remainingSize = (try? crashURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        XCTAssertEqual(remainingSize, 0)
        await client.close()
    }

    func testPrivacyManifestResourceIsBundled() {
        #if SWIFT_PACKAGE
        XCTAssertNotNil(Bundle.module.url(forResource: "PrivacyInfo", withExtension: "xcprivacy"))
        #endif
    }

    func testKSCrashCoreMonitorsActivateDeactivateAndNormalizeAddresses() async throws {
        let directory = try temporaryDirectory()
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: directory,
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: true,
                enableHangIntegration: false
            ),
            transport: transport
        )

        #if SWIFT_PACKAGE
        let activeMask = tracera_crash_active_monitor_mask()
        XCTAssertNotEqual(activeMask & UInt32(TRACERA_CRASH_MONITOR_SIGNAL), 0, "KSCrash Signal monitor must be active")
        XCTAssertNotEqual(activeMask & UInt32(TRACERA_CRASH_MONITOR_NSEXCEPTION), 0, "KSCrash NSException monitor must be active")

        var canonical: UInt64 = 0
        var imageIdBuffer = [CChar](repeating: 0, count: 40)
        let symbolAddr = UInt64(UInt(bitPattern: dlsym(UnsafeMutableRawPointer(bitPattern: -2), "tracera_crash_install")))
        XCTAssertNotEqual(symbolAddr, 0)
        let rc = imageIdBuffer.withUnsafeMutableBufferPointer { ptr in
            tracera_crash_normalize_address(symbolAddr, &canonical, ptr.baseAddress, UInt32(ptr.count))
        }
        XCTAssertEqual(rc, 0)
        XCTAssertNotEqual(canonical, 0)
        XCTAssertFalse(String(cString: imageIdBuffer).isEmpty)
        #endif

        await client.close()

        #if SWIFT_PACKAGE
        XCTAssertEqual(tracera_crash_active_monitor_mask(), 0, "KSCrash monitors must deactivate on close")
        #endif
    }

    func testStructuredNativeCrashBypassesGenericJsonLimitsAndServerURLNormalizes() async throws {
        // serverURL without /api must normalize cleanly to /api
        XCTAssertEqual(
            TraceraClient.normalizeServerURL(URL(string: "https://collector.test")!)?.absoluteString,
            "https://collector.test/api"
        )
        XCTAssertEqual(
            TraceraClient.normalizeServerURL(URL(string: "https://collector.test/tracera/")!)?.absoluteString,
            "https://collector.test/tracera/api"
        )
        XCTAssertEqual(
            TraceraClient.normalizeServerURL(URL(string: "https://collector.test/api/")!)?.absoluteString,
            "https://collector.test/api"
        )

        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test")!,
                authentication: .tracera(accessKey: "public-key"),
                build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1.0.0", buildNumber: "1"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        _ = client.screenView("OrderDetailVC", name: "订单详情")
        _ = client.captureEvent(name: "cta_tap")
        _ = client.screenView("HomeVC")
        await client.flush()

        let events = transport.envelopes.flatMap(\.events)
        let namedView = try XCTUnwrap(events.first(where: { $0.name == "screen_view" && $0.route == "OrderDetailVC" }))
        XCTAssertEqual(namedView.pageIdentity, TraceraPageIdentity(key: "OrderDetailVC", name: "订单详情"))
        let childEvent = try XCTUnwrap(events.first(where: { $0.name == "cta_tap" }))
        XCTAssertEqual(childEvent.pageIdentity, TraceraPageIdentity(key: "OrderDetailVC", name: "订单详情"))
        let unnamedView = try XCTUnwrap(events.first(where: { $0.name == "screen_view" && $0.route == "HomeVC" }))
        XCTAssertNil(unnamedView.pageIdentity)

        // Rich native_crash with >64 nested JSON keys and >4000 char stack must pass validateCollect
        let frames: [[String: Any]] = (0 ..< 20).map { idx in
            [
                "instructionAddress": "0x10000\(String(idx, radix: 16))",
                "imageId": "img-\(idx)",
                "symbol": "frame_\(idx)",
                "file": "File\(idx).swift",
                "line": idx + 1,
                "inApp": true,
            ]
        }
        let images: [[String: Any]] = (0 ..< 10).map { idx in
            [
                "imageId": "img-\(idx)",
                "arch": "arm64",
                "name": "Module\(idx)",
                "loadAddress": "0x100000000",
                "sizeBytes": 4096,
                "uuid": "00000000-0000-0000-0000-00000000000\(idx)",
            ]
        }
        let richPayload: [String: Any] = [
            "schemaVersion": 2,
            "meta": [
                "sentAt": 1_800_000_000_000,
                "sdkName": "tracera-apple",
                "sdkVersion": "1.0.0",
                "runtimePlatform": "ios",
                "sessionId": "session-rich-crash",
                "clientId": "client-rich-crash",
                "build": [
                    "applicationId": "io.tracera.test",
                    "applicationVersion": "1.0.0",
                    "buildNumber": "1",
                ],
            ],
            "events": [
                [
                    "eventId": "event-rich-crash",
                    "timestamp": 1_800_000_000_000,
                    "type": "error",
                    "name": "native_crash",
                    "data": [
                        "severity": "fatal",
                        "errorName": "Signal11",
                        "message": "SIGSEGV",
                        "mechanism": "posix_signal",
                        "crashedThreadId": "main",
                        "binaryImages": images,
                        "fingerprint": [String(repeating: "f", count: 160)],
                        "breadcrumbs": [
                            [
                                "timestamp": 1_800_000_000_000,
                                "category": "navigation",
                                "message": "opened checkout",
                                "level": "info",
                            ],
                        ],
                        "threads": [
                            [
                                "id": "main",
                                "name": "main",
                                "crashed": true,
                                "stack": String(repeating: "a", count: 8_000),
                                "frames": frames,
                            ],
                        ],
                    ],
                ],
            ],
        ]
        let richData = try JSONSerialization.data(withJSONObject: richPayload)
        XCTAssertNoThrow(try TraceraProtocolValidator.validateCollect(data: richData))

        // Non-HTTP ignoredPageUrlPrefixes and up to 64 ignoredErrorPatterns must be accepted
        let policyResponse: [String: Any] = [
            "success": true,
            "message": "",
            "code": "SUCCESS",
            "timestamp": 1_800_000_002_000,
            "requestId": "req-policy-64",
            "result": [
                "schemaVersion": 2,
                "collectionPolicy": [
                    "schemaVersion": 2,
                    "revision": 1,
                    "expiresAt": 1_800_003_600_000,
                    "basePerformanceEnabled": true,
                    "networkEnabled": true,
                    "errorEnabled": true,
                    "behaviorCustomEnabled": true,
                    "detailSessionSampleRate": 1,
                    "ignoredPageUrlPrefixes": ["/pages/debug", "DebugViewController"],
                    "ignoredHttpUrlPrefixes": ["https://health.test/ping"],
                    "ignoredErrorPatterns": (0 ..< 64).map { "ignored-pattern-\($0)" },
                ],
                "pluginControls": [:],
                "deliveryReceipt": [
                    "schemaVersion": 1,
                    "batchId": "batch-64",
                    "acceptedEventIds": ["event-1"],
                ],
            ],
        ]
        let policyData = try JSONSerialization.data(withJSONObject: policyResponse)
        let parsedPolicy = try TraceraProtocolValidator.validateDurableCollectSuccessEnvelope(
            data: policyData,
            expectedBatchId: "batch-64",
            requestedEventIds: ["event-1"]
        )
        XCTAssertEqual(parsedPolicy.collectionPolicy?.ignoredErrorPatterns.count, 64)
        XCTAssertEqual(parsedPolicy.collectionPolicy?.ignoredPageURLPrefixes, ["/pages/debug", "DebugViewController"])

        await client.close()
    }

    func testIgnoredPageURLPrefixesSuppressesMatchingScreensAndEvents() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1.0.0", buildNumber: "1"),
                collection: TraceraCollectionOptions(
                    ignoredPageURLPrefixes: ["Debug", "/internal/"]
                ),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        XCTAssertNil(client.screenView("DebugMenuVC", name: "调试页"))
        XCTAssertNil(client.captureEvent(name: "debug_tap"))
        XCTAssertNotNil(client.screenView("CheckoutVC", name: "结账页"))
        XCTAssertNotNil(client.captureEvent(name: "pay_tap"))
        await client.flush()

        let events = transport.envelopes.flatMap(\.events)
        XCTAssertFalse(events.contains(where: { $0.route == "DebugMenuVC" || $0.name == "debug_tap" }))
        XCTAssertTrue(events.contains(where: { $0.name == "screen_view" && $0.route == "CheckoutVC" }))
        XCTAssertTrue(events.contains(where: { $0.name == "pay_tap" && $0.route == "CheckoutVC" }))
        await client.close()
    }

    func testOptOutSuppressesDiskWritesAndStartupClearsStaleBreadcrumbsAndFreezesAppVersion() async throws {
        let dir = try temporaryDirectory()
        // 1) Initial opt-out writes zero sidecar/session/client-id files
        let silentTransport = ReceiptTransport()
        let silentClient = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                appVersion: "1.0.0",
                build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1.0.0", buildNumber: "10"),
                outboxDirectory: dir,
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false,
                initialOptOut: true
            ),
            transport: silentTransport
        )
        _ = silentClient.screenView("SilentScreen")
        silentClient.addBreadcrumb(category: "custom", message: "must_not_persist")
        await silentClient.close()
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.appendingPathComponent("crash-sidecar.json").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.appendingPathComponent("breadcrumbs.json").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.appendingPathComponent("client-id").path))

        // 2) Capture under v1.0.0 without flushing, then reopen under v2.0.0 and flush -> frozen v1.0.0 preserved!
        let v1Transport = ReceiptTransport()
        let v1Client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                appVersion: "1.0.0",
                build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1.0.0", buildNumber: "10"),
                outboxDirectory: dir,
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: v1Transport
        )
        v1Client.addBreadcrumb(category: "custom", message: "stale_breadcrumb_from_v1")
        XCTAssertNotNil(v1Client.captureEvent(name: "offline_in_v1"))
        await v1Client.close()

        let v2Transport = ReceiptTransport()
        let v2Client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                appVersion: "2.0.0",
                build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "2.0.0", buildNumber: "20"),
                outboxDirectory: dir,
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: v2Transport
        )
        await v2Client.flush()
        let v1Envelope = v2Transport.envelopes.first(where: { $0.events.contains(where: { $0.name == "offline_in_v1" }) })
        XCTAssertEqual(v1Envelope?.meta.appVersion, "1.0.0")
        await v2Client.close()

        // Confirm startup cleared stale v1 breadcrumbs on disk
        let crumbsData = try Data(contentsOf: dir.appendingPathComponent("breadcrumbs.json"))
        let decodedCrumbs = try JSONDecoder().decode([TraceraBreadcrumb].self, from: crumbsData)
        XCTAssertTrue(decodedCrumbs.isEmpty)
    }

    func testProcessStartColdStartFilteringAndComputation() {
        #if canImport(Darwin)
        let startMs = TraceraProcessStart.processStartTimeMs()
        XCTAssertNotNil(startMs)
        if let startMs {
            XCTAssertGreaterThan(startMs, 1_577_836_800_000) // after 2020-01-01
            XCTAssertLessThanOrEqual(startMs, TraceraClock.now + 1_000)
        }
        #endif
        XCTAssertEqual(
            TraceraProcessStart.coldStartDurationMs(nowMs: 10_500, processStartMs: 10_000, isPrewarmed: false),
            500
        )
        XCTAssertNil(
            TraceraProcessStart.coldStartDurationMs(nowMs: 10_500, processStartMs: 10_000, isPrewarmed: true)
        )
        XCTAssertNil(
            TraceraProcessStart.coldStartDurationMs(nowMs: 75_000, processStartMs: 10_000, isPrewarmed: false)
        )
        XCTAssertNil(
            TraceraProcessStart.coldStartDurationMs(nowMs: 10_000, processStartMs: 10_000, isPrewarmed: false)
        )
        XCTAssertNil(
            TraceraProcessStart.coldStartDurationMs(nowMs: 9_500, processStartMs: 10_000, isPrewarmed: false)
        )
        XCTAssertTrue(TraceraProcessStart.isPrewarmed(environment: ["ActivePrewarm": "1"]))
        XCTAssertFalse(TraceraProcessStart.isPrewarmed(environment: [:]))
    }

    func testEnterAndExitScreenPreventsOverlappingClobberAndSurvivesSessionRotation() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        // Enter A -> Enter B (overlapping animated transition) -> late Exit A must NOT close B
        let screenA = try XCTUnwrap(client.enterScreen("Home", name: "首页"))
        let screenB = try XCTUnwrap(client.enterScreen("PetDetail", name: "宠物详情"))
        XCTAssertNil(client.exitScreen(screenA, reason: "navigation"))

        // Rotate session while on B -> screenId must survive so Exit B still closes B
        client.resetSession()
        XCTAssertNotNil(client.exitScreen(screenB, reason: "navigation"))

        await client.flush()
        let events = transport.envelopes.flatMap(\.events)
        let screenEnds = events.filter { $0.type == "view" && $0.name == "screen_end" }
        XCTAssertEqual(screenEnds.filter { $0.route == "Home" }.count, 1)
        XCTAssertEqual(screenEnds.filter { $0.route == "PetDetail" }.count, 2) // 1 session_reset + 1 navigation
        XCTAssertEqual(
            events.first(where: { $0.type == "view" && $0.name == "screen_view" && $0.route == "PetDetail" })?.pageIdentity,
            TraceraPageIdentity(key: "PetDetail", name: "宠物详情")
        )
        await client.close()
    }

    func testURLSessionReusesHostSessionAndSupportsUploadAndStreamingBytes() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        let hostSession = URLSession(configuration: configuration)
        let wrapper = TraceraURLSession(client: client, session: hostSession)

        // 1) upload(for:from:)
        StubURLProtocol.configure(
            status: 201,
            headers: [
                "x-request-id": "upload-req-1",
                "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            ],
            body: Data("{\"ok\":true}".utf8)
        )
        var uploadReq = URLRequest(url: URL(string: "https://business.test/api/media?secret=1")!)
        uploadReq.httpMethod = "POST"
        let (uploadBody, uploadResponse) = try await wrapper.upload(for: uploadReq, from: Data("img-bytes".utf8))
        XCTAssertEqual(String(decoding: uploadBody, as: UTF8.self), "{\"ok\":true}")
        XCTAssertEqual((uploadResponse as? HTTPURLResponse)?.statusCode, 201)

        // 2) upload(for:fromFile:)
        let tempFile = try temporaryDirectory().appendingPathComponent("payload.bin")
        try Data("file-payload".utf8).write(to: tempFile)
        let (_, fileUploadResponse) = try await wrapper.upload(for: uploadReq, fromFile: tempFile)
        XCTAssertEqual((fileUploadResponse as? HTTPURLResponse)?.statusCode, 201)

        // 3) bytes(for:) SSE streaming
        let ssePayload = "event: delta\ndata: hello\n\nevent: done\ndata: ok\n\n"
        StubURLProtocol.configure(
            status: 200,
            headers: [
                "content-type": "text/event-stream",
                "x-request-id": "sse-req-1",
            ],
            body: Data(ssePayload.utf8)
        )
        var sseReq = URLRequest(url: URL(string: "https://business.test/api/ai/stream")!)
        sseReq.httpMethod = "POST"
        let (stream, sseResponse) = try await wrapper.bytes(for: sseReq)
        XCTAssertEqual((sseResponse as? HTTPURLResponse)?.statusCode, 200)
        var collectedBytes: [UInt8] = []
        for try await byte in stream {
            collectedBytes.append(byte)
        }
        XCTAssertEqual(String(decoding: collectedBytes, as: UTF8.self), ssePayload)

        // 4) invalidateAndCancel must NOT invalidate caller-owned hostSession
        wrapper.invalidateAndCancel()
        let (_, afterInvalidate) = try await hostSession.data(for: URLRequest(url: URL(string: "https://business.test/ping")!))
        XCTAssertEqual((afterInvalidate as? HTTPURLResponse)?.statusCode, 200)
        hostSession.invalidateAndCancel()

        await client.flush()
        let httpEvents = transport.envelopes.flatMap(\.events).filter { $0.type == "network" && $0.name == "http" }
        XCTAssertEqual(httpEvents.count, 3)
        let uploadEvent = try XCTUnwrap(httpEvents.first(where: { $0.data["requestId"] == .string("upload-req-1") }))
        XCTAssertEqual(uploadEvent.data["url"], .string("https://business.test/api/media"))
        XCTAssertEqual(uploadEvent.data["status"], .number(201))
        XCTAssertEqual(uploadEvent.data["traceId"], .string("4bf92f3577b34da6a3ce929d0e0e4736"))
        let sseEvent = try XCTUnwrap(httpEvents.first(where: { $0.data["requestId"] == .string("sse-req-1") }))
        XCTAssertEqual(sseEvent.data["url"], .string("https://business.test/api/ai/stream"))
        XCTAssertEqual(sseEvent.data["status"], .number(200))
        XCTAssertEqual(sseEvent.data["outcome"], .string("success"))

        await client.close()
    }

    #if canImport(SwiftUI)
    @MainActor
    func testSwiftUITraceraScreenModifierCompilesWithExplicitAndImplicitClient() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        XCTAssertTrue(TraceraClient.currentActiveClient === client)
        let explicitView = Text("Explicit").traceraScreen("BantaHome", name: "首页", client: client)
        let implicitView = Text("Implicit").traceraScreen("BantaProfile", name: "我的")
        _ = (explicitView, implicitView)
        await client.close()
        XCTAssertNil(TraceraClient.currentActiveClient)
    }
    #endif

    #if canImport(UIKit)
    @MainActor
    func testUIKitLifecycleIntegrationCapturesColdAndWarmStartPerformance() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: true,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.post(name: UIApplication.willEnterForegroundNotification, object: nil)
        try await Task.sleep(nanoseconds: 25_000_000)
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)

        await client.flush()
        let events = transport.envelopes.flatMap(\.events)
        let appStartPerf = events.filter { $0.type == "performance" && $0.name == "app_start" }
        // Warm start is guaranteed on the second activation; cold start is captured when process age <= 60s.
        XCTAssertTrue(
            appStartPerf.contains(where: { $0.data["startKind"] == .string("warm") }),
            "expected warm app_start performance event, got: \(appStartPerf)"
        )
        if TraceraProcessStart.coldStartDurationMs() != nil {
            XCTAssertTrue(
                appStartPerf.contains(where: { $0.data["startKind"] == .string("cold") }),
                "expected cold app_start performance event when process started within 60s"
            )
        }
        XCTAssertTrue(events.contains(where: { $0.type == "lifecycle" && $0.name == "app_foreground" }))
        XCTAssertTrue(events.contains(where: { $0.type == "lifecycle" && $0.name == "app_background" }))
        await client.close()
    }
    #endif

    func testLiveCollectorEndToEndWhenConfigured() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let serverRaw = env["TRACERA_LIVE_SERVER_URL"],
              !serverRaw.isEmpty,
              let serverURL = URL(string: serverRaw),
              let accessKey = env["TRACERA_LIVE_ACCESS_KEY"],
              !accessKey.isEmpty else {
            throw XCTSkip("Set TRACERA_LIVE_SERVER_URL and TRACERA_LIVE_ACCESS_KEY to run live collector verification")
        }
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: serverURL,
                authentication: .tracera(accessKey: accessKey),
                environment: "development",
                appVersion: "1.0.0-sim",
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            )
        )
        let marker = env["TRACERA_LIVE_MARKER"] ?? "ios-sim-\(UUID().uuidString.prefix(8))"
        _ = client.appStartPerformance(kind: "cold", durationMs: 420)
        let screen = client.enterScreen("SimulatorHome", name: "模拟器首页")
        client.setUser(id: "sim-user-\(marker)")
        client.addBreadcrumb(category: "custom", message: "simulator_live_probe")
        _ = client.captureEvent(name: "simulator_live_probe", data: ["marker": .string(marker)])
        _ = client.capture(error: NSError(domain: "io.tracera.sim", code: 5001, userInfo: [NSLocalizedDescriptionKey: "TRACERA_IOS_SIM_ERROR_\(marker)"]))
        if let screen {
            _ = client.exitScreen(screen, reason: "navigation")
        }
        await client.flush()
        let diagnostics = client.diagnosticSnapshot()
        XCTAssertFalse(
            diagnostics.contains(where: { $0.code == "DELIVERY_FAILED" || $0.code == "DELIVERY_BATCH_REJECTED" }),
            "Unexpected live delivery diagnostics: \(diagnostics)"
        )
        await client.close()
    }

    func testExitScreenIgnoresStaleScreenIdAfterNewScreenOpens() async throws {
        let transport = ReceiptTransport()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: try temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false
            ),
            transport: transport
        )
        let baseAt = TraceraClock.now - 1_000
        let first = try XCTUnwrap(client.enterScreen("ScreenA", name: "页面 A", at: baseAt))
        let second = try XCTUnwrap(client.enterScreen("ScreenB", name: "页面 B", at: baseAt + 100))
        XCTAssertNotEqual(first, second)
        // Late disappear of ScreenA must not close ScreenB
        XCTAssertNil(client.exitScreen(first, reason: "navigation", at: baseAt + 200))
        // Closing ScreenB with its own token succeeds
        XCTAssertNotNil(client.exitScreen(second, reason: "navigation", at: baseAt + 500))
        await client.flush()
        let allEvents = transport.envelopes.flatMap(\.events)
        let screenEnds = allEvents.filter { $0.type == "view" && $0.name == "screen_end" }
        XCTAssertEqual(screenEnds.count, 2)
        XCTAssertEqual(screenEnds.last?.route, "ScreenB")
        await client.close()
    }
}
