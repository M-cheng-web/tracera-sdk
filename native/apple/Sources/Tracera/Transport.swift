#if SWIFT_PACKAGE
import CTraceraCrash
#endif
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private let traceraGzipMinPayloadBytes = 2 * 1_024
private let traceraMaxResponseBytes = 64 * 1_024
private let traceraMaxRetryAfterMs: Int64 = 24 * 60 * 60 * 1_000

/// Delta seconds or an HTTP date; anything else, and the past, is 0.
func traceraRetryAfterMs(_ value: String?, now: Int64 = TraceraClock.now) -> Int64 {
    guard let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return 0 }
    if text.utf8.allSatisfy({ (48 ... 57).contains($0) }) {
        guard let seconds = Int64(text), seconds < traceraMaxRetryAfterMs / 1_000 else { return traceraMaxRetryAfterMs }
        return seconds * 1_000
    }
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
    guard let date = formatter.date(from: text) else { return 0 }
    return max(0, min(traceraMaxRetryAfterMs, Int64(date.timeIntervalSince1970 * 1_000) - now))
}

/// A redirect would forward credential headers to another origin; the 3xx is reported as a failure instead.
private final class TraceraRedirectRefusal: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _: URLSession,
        task _: URLSessionTask,
        willPerformHTTPRedirection _: HTTPURLResponse,
        newRequest _: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

func traceraTryGzipCompress(_ input: Data) -> Data? {
    guard input.count >= traceraGzipMinPayloadBytes else { return nil }
    var outPtr: UnsafeMutablePointer<UInt8>?
    var outLen: Int = 0
    let rc: Int32 = input.withUnsafeBytes { raw in
        guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return -1 }
        return tracera_gzip_compress(base, input.count, &outPtr, &outLen)
    }
    guard rc == 0, let ptr = outPtr, outLen > 0, outLen < input.count else {
        if let ptr = outPtr { tracera_gzip_free(ptr) }
        return nil
    }
    let result = Data(bytes: ptr, count: outLen)
    tracera_gzip_free(ptr)
    return result
}

protocol TraceraTransport: Sendable {
    func send(envelope: TraceraCollectEnvelope) async throws -> TraceraDurableCollectSuccess
}

enum TraceraTransportError: Error, Equatable {
    case invalidResponse
    case httpStatus(Int, retryAfterMs: Int64 = 0)

    /// Only HTTP 400/422 indicate terminal schema rejection. Network failures,
    /// 408/429 rate limits, 502/503/504 maintenance, and 403 SUSPENDED MUST NOT
    /// increment the local outbox deletion counter.
    var isTerminalSchemaRejection: Bool {
        switch self {
        case let .httpStatus(code, _):
            return code == 400 || code == 422
        case .invalidResponse:
            return false
        }
    }

    var retryAfterMs: Int64 {
        switch self {
        case let .httpStatus(_, retryAfterMs):
            return retryAfterMs
        case .invalidResponse:
            return 0
        }
    }
}

final class TraceraURLSessionTransport: TraceraTransport, @unchecked Sendable {
    private let collectURL: URL
    private let accessKey: String?
    private let customHeaders: @Sendable ([String: String]) throws -> [String: String]
    private let session: URLSession
    private let encoder = JSONEncoder()
    private let redirectRefusal = TraceraRedirectRefusal()

    init(
        serverURL: URL,
        accessKey: String?,
        session: URLSession = .shared,
        customHeaders: @escaping @Sendable ([String: String]) throws -> [String: String] = { $0 }
    ) {
        let normalized = serverURL.absoluteString.hasSuffix("/") ? String(serverURL.absoluteString.dropLast()) : serverURL.absoluteString
        collectURL = URL(string: "\(normalized)/collect")!
        self.accessKey = accessKey
        self.session = session
        self.customHeaders = customHeaders
    }

    func send(envelope: TraceraCollectEnvelope) async throws -> TraceraDurableCollectSuccess {
        guard let delivery = envelope.delivery else { throw TraceraTransportError.invalidResponse }
        let rawBody = try encoder.encode(envelope)
        let compressedBody = traceraTryGzipCompress(rawBody)
        var headers = ["content-type": "application/json"]
        if compressedBody != nil { headers["content-encoding"] = "gzip" }
        if let accessKey { headers["x-tracera-access-key"] = accessKey }
        headers = try customHeaders(headers)
        guard headers.count <= 64 else { throw TraceraTransportError.invalidResponse }
        var normalizedNames = Set<String>()
        for (name, value) in headers {
            let validName = !name.isEmpty && name.count <= 120 && name.unicodeScalars.allSatisfy { scalar in
                CharacterSet(charactersIn: "!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ").contains(scalar)
            }
            guard validName, value.count <= 2_000, !value.contains("\r"), !value.contains("\n"), normalizedNames.insert(name.lowercased()).inserted else {
                throw TraceraTransportError.invalidResponse
            }
        }
        var request = URLRequest(url: collectURL)
        request.httpMethod = "POST"
        request.timeoutInterval = 5
        // The hook owns the final headers: only send gzip bytes that are still declared as such.
        let declaresGzip = headers.contains { name, value in
            name.lowercased() == "content-encoding" && value.trimmingCharacters(in: .whitespaces).lowercased() == "gzip"
        }
        request.httpBody = declaresGzip ? compressedBody ?? rawBody : rawBody
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        let (data, response) = try await session.data(for: request, delegate: redirectRefusal)
        guard let http = response as? HTTPURLResponse else { throw TraceraTransportError.invalidResponse }
        guard (200 ... 299).contains(http.statusCode) else { throw TraceraTransportError.httpStatus(http.statusCode, retryAfterMs: traceraRetryAfterMs(http.value(forHTTPHeaderField: "retry-after"))) }
        guard data.count <= traceraMaxResponseBytes else { throw TraceraTransportError.invalidResponse }
        return try TraceraProtocolValidator.validateDurableCollectSuccessEnvelope(
            data: data,
            expectedBatchId: delivery.batchId,
            requestedEventIds: delivery.eventIds,
            responseRequestId: http.value(forHTTPHeaderField: "x-request-id")
        )
    }
}
