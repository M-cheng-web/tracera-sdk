import Foundation
import XCTest
#if SWIFT_PACKAGE
import CTraceraCrash
#endif
@testable import Tracera

/// Answers every delivery through a closure and remembers what was sent.
private final class ScriptedTransport: TraceraTransport, @unchecked Sendable {
    typealias Answer = @Sendable (TraceraCollectEnvelope) async throws -> TraceraDurableCollectSuccess

    private let lock = NSLock()
    private var sent: [TraceraCollectEnvelope] = []
    private var answer: Answer

    init(_ answer: @escaping Answer = { ScriptedTransport.accept($0) }) { self.answer = answer }

    var envelopes: [TraceraCollectEnvelope] {
        lock.lock()
        defer { lock.unlock() }
        return sent
    }

    var events: [TraceraEvent] { envelopes.flatMap(\.events) }

    func respond(_ next: @escaping Answer) {
        lock.lock()
        answer = next
        lock.unlock()
    }

    private func record(_ envelope: TraceraCollectEnvelope) -> Answer {
        lock.lock()
        defer { lock.unlock() }
        sent.append(envelope)
        return answer
    }

    func send(envelope: TraceraCollectEnvelope) async throws -> TraceraDurableCollectSuccess {
        try await record(envelope)(envelope)
    }

    static func accept(_ envelope: TraceraCollectEnvelope, diagnostics: [String] = []) -> TraceraDurableCollectSuccess {
        TraceraDurableCollectSuccess(
            receipt: TraceraDeliveryReceipt(batchId: envelope.delivery!.batchId, acceptedEventIds: envelope.events.map(\.eventId)),
            collectionPolicy: nil,
            diagnostics: diagnostics
        )
    }
}

/// Counts requests per host and redirects `redirect.test` to another origin.
private final class RedirectingURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    private static var requests: [URLRequest] = []
    private static var bodies: [Data] = []

    static func reset() {
        lock.lock()
        requests = []
        bodies = []
        lock.unlock()
    }

    static func recorded() -> (requests: [URLRequest], bodies: [Data]) {
        lock.lock()
        defer { lock.unlock() }
        return (requests, bodies)
    }

    override class func canInit(with _: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4_096)
            while case let count = stream.read(&buffer, maxLength: buffer.count), count > 0 { body.append(contentsOf: buffer.prefix(count)) }
            stream.close()
        }
        Self.lock.lock()
        Self.requests.append(request)
        Self.bodies.append(body)
        Self.lock.unlock()
        let redirects = request.url!.host == "redirect.test"
        let target = URL(string: "https://elsewhere.test/collect")!
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: redirects ? 307 : 503,
            httpVersion: "HTTP/1.1",
            headerFields: redirects ? ["location": target.absoluteString] : ["retry-after": "120"]
        )!
        if redirects {
            var next = request
            next.url = target
            client?.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class ClientBoundariesTests: XCTestCase {
    private func temporaryDirectory() throws -> URL {
        let value = FileManager.default.temporaryDirectory.appendingPathComponent("tracera-apple-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: value, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: value) }
        return value
    }

    private func makeClient(
        directory: URL,
        transport: ScriptedTransport,
        userId: String? = nil,
        crash: Bool = false,
        network: Bool = false,
        optedOut: Bool = false
    ) throws -> TraceraClient {
        try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "2.0.0", buildNumber: "20"),
                initialUserId: userId,
                outboxDirectory: directory,
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: network,
                enableCrashIntegration: crash,
                enableHangIntegration: false,
                initialOptOut: optedOut
            ),
            transport: transport
        )
    }

    private func envelope(events: [TraceraEvent]) -> TraceraCollectEnvelope {
        TraceraCollectEnvelope(
            meta: TraceraCollectMeta(sentAt: 1, sdkName: "tracera-apple", sdkVersion: "1.0.0", runtimePlatform: "ios", sessionId: "session-test", clientId: "client-test"),
            events: events,
            delivery: TraceraDurableDelivery(batchId: "batch-test", eventIds: events.map(\.eventId))
        )
    }

    // MARK: - Crash recovery

    private func writePendingCrash(in directory: URL, reportId: String, imageId: String = "image-previous") throws {
        var record = tracera_crash_record()
        record.version = 5
        record.signal_number = SIGSEGV
        record.frame_count = 1
        record.program_counter = 0x100004120
        record.occurred_at_ms = UInt64(TraceraClock.now - 5_000)
        record.frame_addresses.0 = 0x100004120
        record.frame_canonical_addresses.0 = 0x100004120
        withUnsafeMutablePointer(to: &record.crash_report_id) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: 64) { target in
                _ = reportId.withCString { strncpy(target, $0, 63) }
            }
        }
        withUnsafeMutablePointer(to: &record.frame_image_ids) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: Int(TRACERA_CRASH_MAX_FRAMES) * 40) { target in
                _ = imageId.withCString { strncpy(target, $0, 39) }
            }
        }
        try withUnsafeBytes(of: &record) { Data($0) }.write(to: directory.appendingPathComponent("pending-crash.bin"))
    }

    private func writeSidecar(in directory: URL, reportId: String, userId: String?) throws {
        let image = TraceraNativeBinaryImage(imageId: "image-previous", arch: "arm64", loadAddress: "0x100000000")
        let sidecar = TraceraCrashSidecar(
            crashReportId: reportId,
            clientId: "client-previous-1234",
            sessionId: "session-previous-1234",
            userId: userId,
            userName: nil,
            appVersion: "1.0.0",
            environment: nil,
            networkType: nil,
            tags: nil,
            collectionPolicy: nil,
            build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1.0.0", buildNumber: "10"),
            // The same image twice must not take the process down again.
            binaryImages: [image, image]
        )
        try JSONEncoder().encode(sidecar).write(to: directory.appendingPathComponent("crash-sidecar.json"))
        try JSONEncoder().encode([TraceraBreadcrumb(category: "custom", message: "before the crash")])
            .write(to: directory.appendingPathComponent("breadcrumbs.json"))
    }

    private func recoveredCrash(_ transport: ScriptedTransport) throws -> (meta: TraceraCollectMeta, event: TraceraEvent) {
        let envelope = try XCTUnwrap(transport.envelopes.first { $0.events.contains { $0.name == "native_crash" } })
        return (envelope.meta, try XCTUnwrap(envelope.events.first { $0.name == "native_crash" }))
    }

    func testRecoveredCrashKeepsTheIdentityOfThePreviousRun() async throws {
        let directory = try temporaryDirectory()
        try writePendingCrash(in: directory, reportId: "crash-previous")
        try writeSidecar(in: directory, reportId: "crash-previous", userId: nil)
        let transport = ScriptedTransport()
        let client = try makeClient(directory: directory, transport: transport, userId: "user-now", crash: true, network: true)
        client.updateNetworkType("wifi")
        client.addBreadcrumb(category: "custom", message: "after the restart")
        await client.flush()

        let crash = try recoveredCrash(transport)
        XCTAssertEqual(crash.meta.sessionId, "session-previous-1234")
        XCTAssertNil(crash.meta.userId, "a run without a user must not inherit the current one")
        XCTAssertNil(crash.meta.networkType)
        guard case let .array(crumbs)? = crash.event.data["breadcrumbs"], case let .object(crumb)? = crumbs.first,
              case let .array(threads)? = crash.event.data["threads"], case let .object(thread)? = threads.first,
              case let .array(frames)? = thread["frames"], case let .object(frame)? = frames.first else {
            return XCTFail("expected breadcrumbs and frames")
        }
        XCTAssertEqual(crumbs.count, 1)
        XCTAssertEqual(crumb["message"], .string("before the crash"))
        XCTAssertEqual(frame["imageAddress"], .string("0x100000000"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent("previous-crash-sidecar.json").path))
        await client.close()
    }

    func testEvidenceOfAnotherCrashIsNotAdopted() async throws {
        let directory = try temporaryDirectory()
        try writePendingCrash(in: directory, reportId: "crash-previous")
        try writeSidecar(in: directory, reportId: "crash-unrelated", userId: "user-previous")
        let transport = ScriptedTransport()
        let client = try makeClient(directory: directory, transport: transport, userId: "user-now", crash: true)
        await client.flush()

        let crash = try recoveredCrash(transport)
        XCTAssertNotEqual(crash.meta.sessionId, "session-previous-1234")
        XCTAssertNil(crash.meta.userId)
        XCTAssertNil(crash.event.data["breadcrumbs"])
        await client.close()
    }

    func testOversizedNativeFailureIsCutToTheEventLimit() throws {
        let images: [TraceraJSONValue] = (0 ..< 256).map { .object(["imageId": .string("image-\($0)"), "name": .string(String(repeating: "n", count: 200))]) }
        let frames: [TraceraJSONValue] = (0 ..< 128).map { .object(["instructionAddress": .string("0x1"), "imageId": .string("image-\($0 % 4)")]) }
        let crumbs: [TraceraJSONValue] = (0 ..< 30).map { index in
            .object(["timestamp": .number(Double(index + 1)), "category": .string("custom"), "message": .string(String(repeating: "崩", count: 300)), "data": .object(["note": .string(String(repeating: "溃", count: 300))])])
        }
        let event = TraceraEvent(eventId: "event-crash", type: "error", name: "native_crash", data: [
            "severity": .string("fatal"),
            "errorName": .string("Signal11"),
            "message": .string("crash"),
            "mechanism": .string("posix_signal"),
            "crashedThreadId": .string("main"),
            "binaryImages": .array(images),
            "breadcrumbs": .array(crumbs),
            "threads": .array([.object(["id": .string("main"), "crashed": .bool(true), "stack": .string(String(repeating: "栈", count: 32_000)), "frames": .array(frames)])]),
        ])
        let fitted = TraceraClient.fitNativeFailure(event)
        guard case let .array(kept)? = fitted.data["binaryImages"] else { return XCTFail("expected images") }
        XCTAssertEqual(kept.count, 4, "only images the stack refers to are useful")
        let meta = TraceraCollectMeta(
            sentAt: 1, sdkName: "tracera-apple", sdkVersion: "1.0.0", runtimePlatform: "ios", sessionId: "session-test", clientId: "client-test",
            build: TraceraBuildIdentity(applicationId: "io.tracera.test", applicationVersion: "1", buildNumber: "1")
        )
        XCTAssertNoThrow(try TraceraProtocolValidator.validateCollect(data: JSONEncoder().encode(TraceraCollectEnvelope(meta: meta, events: [fitted], delivery: nil))))
    }

    // MARK: - Consent

    func testOptOutDeletesEverythingUndeliveredAndCancelsTheRequest() async throws {
        let directory = try temporaryDirectory()
        try writePendingCrash(in: directory, reportId: "crash-previous")
        let started = expectation(description: "request in flight")
        let transport = ScriptedTransport { envelope in
            started.fulfill()
            try await Task.sleep(nanoseconds: 30_000_000_000)
            return ScriptedTransport.accept(envelope)
        }
        let client = try makeClient(directory: directory, transport: transport, crash: true)
        client.addBreadcrumb(category: "custom", message: "private")
        _ = client.captureEvent(name: "queued")
        let flush = Task { await client.flush() }
        await fulfillment(of: [started], timeout: 5)
        client.optOut()
        await flush.value
        await client.flush()
        XCTAssertEqual(transport.envelopes.count, 1, "nothing is sent after optOut()")
        #if SWIFT_PACKAGE
        XCTAssertEqual(tracera_crash_active_monitor_mask(), 0, "no crash is recorded while opted out")
        #endif

        transport.respond { ScriptedTransport.accept($0) }
        client.optIn()
        _ = client.captureEvent(name: "after_opt_in")
        await client.flush()
        let later = transport.envelopes.dropFirst().flatMap(\.events).map(\.name)
        XCTAssertEqual(later, ["after_opt_in"])
        await client.close()
        for name in ["previous-crash-sidecar.json", "previous-breadcrumbs.json"] {
            XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent(name).path), name)
        }
    }

    func testInitialOptOutKeepsTheQueueUntilTheUserDecides() async throws {
        let directory = try temporaryDirectory()
        let failing = ScriptedTransport { _ in throw TraceraTransportError.invalidResponse }
        let first = try makeClient(directory: directory, transport: failing)
        _ = first.captureEvent(name: "queued_earlier")
        await first.close()

        let silent = ScriptedTransport()
        let paused = try makeClient(directory: directory, transport: silent, optedOut: true)
        await paused.flush()
        XCTAssertTrue(silent.envelopes.isEmpty)
        await paused.close()

        let transport = ScriptedTransport()
        let resumed = try makeClient(directory: directory, transport: transport)
        await resumed.flush()
        XCTAssertTrue(transport.events.contains { $0.name == "queued_earlier" })
        await resumed.close()
    }

    // MARK: - Capture limits

    func testOversizedBreadcrumbDataAndMessagesDoNotRejectTheError() async throws {
        struct LongError: Error, CustomStringConvertible { let description = String(repeating: "e", count: 5_000) }
        let transport = ScriptedTransport()
        let client = try makeClient(directory: temporaryDirectory(), transport: transport)
        client.addBreadcrumb(category: "custom", message: "kept", data: ["blob": .string(String(repeating: "x", count: 2_000))])
        XCTAssertNotNil(client.capture(error: LongError()))
        await client.flush()
        let event = try XCTUnwrap(transport.events.first { $0.type == "error" })
        XCTAssertEqual(event.data["message"], .string(String(repeating: "e", count: 2_000)))
        XCTAssertTrue(client.diagnosticSnapshot().contains { $0.code == "BREADCRUMB_DATA_DROPPED" })
        await client.close()
    }

    func testTextIsMeasuredInCodePoints() {
        let family = "👨‍👩‍👧"
        XCTAssertEqual(family.count, 1)
        XCTAssertEqual(family.traceraLength, 5)
        XCTAssertEqual("\r\n\r\n".traceraPrefix(3), "\r\n\r")
        XCTAssertEqual("\u{FEFF}name".traceraTrimmed, "name")
    }

    func testConcurrentCaptureKeepsOneSession() async throws {
        let transport = ScriptedTransport()
        let client = try makeClient(directory: temporaryDirectory(), transport: transport)
        DispatchQueue.concurrentPerform(iterations: 300) { index in _ = client.captureEvent(name: "parallel_\(index)") }
        await client.flush()
        XCTAssertEqual(Set(transport.envelopes.map(\.meta.sessionId)).count, 1)
        await client.close()
    }

    func testUserChangeDuringSessionRotationIsNotLost() async throws {
        let transport = ScriptedTransport()
        let holder = ClientHolder()
        let client = try TraceraClient(
            options: TraceraOptions(
                serverURL: URL(string: "https://collector.test/api")!,
                authentication: .tracera(accessKey: "public-key"),
                outboxDirectory: temporaryDirectory(),
                enableLifecycleIntegration: false,
                enableNetworkStatusIntegration: false,
                enableCrashIntegration: false,
                enableHangIntegration: false,
                beforeEvent: { event in
                    // Runs while the session is being rotated.
                    if event.name == "screen_end" { holder.client?.setUser(id: "user-b") }
                    return event
                }
            ),
            transport: transport
        )
        holder.client = client
        client.setUser(id: "user-a")
        _ = client.screenView("Home")
        client.resetSession()
        _ = client.captureEvent(name: "after_switch")
        await client.flush()
        let envelope = try XCTUnwrap(transport.envelopes.first { $0.events.contains { $0.name == "after_switch" } })
        XCTAssertEqual(envelope.meta.userId, "user-b")
        holder.client = nil
        await client.close()
    }

    func testUnchangedNetworkStatusDoesNotRewriteTheSidecar() async throws {
        let directory = try temporaryDirectory()
        let client = try makeClient(directory: directory, transport: ScriptedTransport())
        client.updateNetworkType("wifi")
        await client.flush()
        let sidecar = directory.appendingPathComponent("crash-sidecar.json")
        XCTAssertTrue(FileManager.default.fileExists(atPath: sidecar.path))
        try FileManager.default.removeItem(at: sidecar)
        client.updateNetworkType("WiFi ")
        await client.flush()
        XCTAssertFalse(FileManager.default.fileExists(atPath: sidecar.path))
        await client.close()
    }

    func testHangCheckThatRanTooLateProvesNothing() {
        XCTAssertTrue(TraceraHangMonitor.isTrustworthy(elapsedMs: 2_000, thresholdMs: 2_000))
        XCTAssertTrue(TraceraHangMonitor.isTrustworthy(elapsedMs: 2_900, thresholdMs: 2_000))
        XCTAssertFalse(TraceraHangMonitor.isTrustworthy(elapsedMs: 60_000, thresholdMs: 2_000))
        XCTAssertFalse(TraceraHangMonitor.isTrustworthy(elapsedMs: -1, thresholdMs: 2_000))
    }

    // MARK: - Delivery

    func testUnusablePolicyStillClearsDeliveredEvents() async throws {
        let directory = try temporaryDirectory()
        let transport = ScriptedTransport { ScriptedTransport.accept($0, diagnostics: ["COLLECTION_POLICY_REJECTED"]) }
        let client = try makeClient(directory: directory, transport: transport)
        _ = client.captureEvent(name: "delivered")
        await client.flush()
        await client.flush()
        XCTAssertEqual(transport.events.filter { $0.name == "delivered" }.count, 1)
        XCTAssertTrue(client.diagnosticSnapshot().contains { $0.code == "COLLECTION_POLICY_REJECTED" })
        await client.close()
    }

    func testReceiptIsIndependentOfPolicyControlsAndRequestId() throws {
        func parse(_ policy: Any?, controls: Any = [String: Any](), header: String? = nil) throws -> TraceraDurableCollectSuccess {
            var result: [String: Any] = [
                "schemaVersion": 2,
                "pluginControls": controls,
                "deliveryReceipt": ["schemaVersion": 1, "batchId": "batch-1", "acceptedEventIds": ["event-1"]],
            ]
            if let policy { result["collectionPolicy"] = policy }
            let body: [String: Any] = ["success": true, "message": "", "code": "SUCCESS", "timestamp": 1_800_000_000_000, "requestId": "request-1", "result": result]
            return try TraceraProtocolValidator.validateDurableCollectSuccessEnvelope(
                data: JSONSerialization.data(withJSONObject: body), expectedBatchId: "batch-1", requestedEventIds: ["event-1"], responseRequestId: header
            )
        }
        let policy: [String: Any] = [
            "schemaVersion": 2, "revision": 1_784_611_448_644, "expiresAt": 1_900_000_000_000,
            "basePerformanceEnabled": true, "networkEnabled": true, "errorEnabled": true, "behaviorCustomEnabled": true, "detailSessionSampleRate": 1,
            "ignoredPageUrlPrefixes": [" padded", "/debug"], "ignoredHttpUrlPrefixes": ["not a url", "https://health.test/ping"],
        ]
        let valid = try parse(policy)
        XCTAssertEqual(valid.collectionPolicy?.revision, 1_784_611_448_644)
        XCTAssertEqual(valid.collectionPolicy?.ignoredPageURLPrefixes, ["/debug"])
        XCTAssertEqual(valid.collectionPolicy?.ignoredHTTPURLPrefixes, ["https://health.test/ping"])
        XCTAssertEqual(valid.diagnostics, [])

        let missing = try parse(nil, controls: "invalid")
        XCTAssertNil(missing.collectionPolicy)
        XCTAssertEqual(missing.receipt.acceptedEventIds, ["event-1"])
        XCTAssertEqual(missing.diagnostics, ["COLLECTION_POLICY_REJECTED", "PLUGIN_CONTROLS_REJECTED"])

        let mismatched = try parse(policy, header: "request-2")
        XCTAssertNil(mismatched.collectionPolicy)
        XCTAssertEqual(mismatched.diagnostics, ["RESPONSE_REQUEST_ID_MISMATCH"])
    }

    func testFailedBatchBecomesDueTogetherAndNotBeforeRetryAfter() throws {
        let outbox = try TraceraOutbox(directory: temporaryDirectory())
        let context = TraceraEventContext(clientId: "client-test", sessionId: "session-test")
        let ids = (0 ..< 20).map { "event-\($0)" }
        for id in ids {
            XCTAssertTrue(try outbox.enqueue(TraceraEvent(eventId: id, timestamp: 1_000, type: "custom", name: "e", data: [:]), context: context, critical: false, now: 1_000))
        }
        try outbox.deferRetry(eventIds: Set(ids), now: 1_000, retryAfterMs: 600_000)
        XCTAssertTrue(try outbox.due(now: 600_999).isEmpty)
        XCTAssertEqual(try outbox.due(now: 601_000).count, 20)
        try outbox.deferRetry(eventIds: Set(ids), now: 601_000)
        XCTAssertEqual(Set(try outbox.due(now: 80_000_000).map(\.nextAttemptAt)).count, 1)
        outbox.close()
    }

    func testRetryAfterAlsoHoldsBackNewEvents() async throws {
        let transport = ScriptedTransport { _ in throw TraceraTransportError.httpStatus(429, retryAfterMs: 60_000) }
        let client = try makeClient(directory: temporaryDirectory(), transport: transport)
        await client.flush()
        XCTAssertEqual(transport.envelopes.count, 1)
        _ = client.captureEvent(name: "captured_while_waiting")
        await client.flush()
        XCTAssertEqual(transport.envelopes.count, 1)
        await client.close()
    }

    func testRetryAfterParsing() {
        XCTAssertEqual(traceraRetryAfterMs("120"), 120_000)
        XCTAssertEqual(traceraRetryAfterMs("99999999999999999999"), 86_400_000)
        XCTAssertEqual(traceraRetryAfterMs("Thu, 01 Jan 1970 00:01:00 GMT", now: 0), 60_000)
        XCTAssertEqual(traceraRetryAfterMs("Thu, 01 Jan 1970 00:01:00 GMT", now: 90_000), 0)
        XCTAssertEqual(traceraRetryAfterMs("soon"), 0)
        XCTAssertEqual(traceraRetryAfterMs(nil), 0)
    }

    func testTransportRefusesRedirectsReadsRetryAfterAndHonoursHeaderHooks() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [RedirectingURLProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let event = TraceraEvent(eventId: "event-1", type: "custom", name: "large", data: ["text": .string(String(repeating: "a", count: 3_000))])

        RedirectingURLProtocol.reset()
        let redirected = TraceraURLSessionTransport(serverURL: URL(string: "https://redirect.test/api")!, accessKey: "secret", session: session)
        do {
            _ = try await redirected.send(envelope: envelope(events: [event]))
            XCTFail("a redirect must fail the delivery")
        } catch {}
        XCTAssertFalse(RedirectingURLProtocol.recorded().requests.contains { $0.url?.host == "elsewhere.test" })

        RedirectingURLProtocol.reset()
        let hooked = TraceraURLSessionTransport(serverURL: URL(string: "https://collector.test/api")!, accessKey: nil, session: session) { _ in
            ["content-type": "application/json", "authorization": "Bearer test"]
        }
        do {
            _ = try await hooked.send(envelope: envelope(events: [event]))
            XCTFail("503 must fail the delivery")
        } catch {
            XCTAssertEqual(error as? TraceraTransportError, .httpStatus(503, retryAfterMs: 120_000))
        }
        let sent = RedirectingURLProtocol.recorded()
        XCTAssertNil(sent.requests.first?.value(forHTTPHeaderField: "content-encoding"))
        XCTAssertNoThrow(try JSONDecoder().decode(TraceraCollectEnvelope.self, from: XCTUnwrap(sent.bodies.first)), "without the header the body must be plain JSON")
    }

    // MARK: - Storage

    func testDamagedQueueIsSetAsideOnce() throws {
        let directory = try temporaryDirectory()
        let database = directory.appendingPathComponent("tracera-outbox.sqlite3")
        try Data((0 ..< 8_192).map { _ in UInt8.random(in: 1 ... 255) }).write(to: database)
        let outbox = try TraceraOutbox(directory: directory)
        XCTAssertEqual(outbox.diagnosticSnapshot()["OUTBOX_QUARANTINED"], 1)
        let quarantined = directory.appendingPathComponent("quarantine.sqlite3").path
        XCTAssertTrue(FileManager.default.fileExists(atPath: quarantined))
        let event = TraceraEvent(eventId: "event-1", timestamp: 1_000, type: "custom", name: "e", data: [:])
        XCTAssertTrue(try outbox.enqueue(event, context: TraceraEventContext(clientId: "client-test", sessionId: "session-test"), critical: false, now: 1_000))
        try outbox.clear()
        XCTAssertEqual(try outbox.count(now: 1_000), 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: quarantined))
        outbox.close()
    }
}

private final class ClientHolder: @unchecked Sendable {
    private let lock = NSLock()
    private var value: TraceraClient?

    var client: TraceraClient? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return value
        }
        set {
            lock.lock()
            value = newValue
            lock.unlock()
        }
    }
}
