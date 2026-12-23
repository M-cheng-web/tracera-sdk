import CoreFoundation
import Foundation

public enum TraceraJSONValue: Codable, Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: TraceraJSONValue])
    case array([TraceraJSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else if let value = try? container.decode(String.self) { self = .string(value) }
        else if let value = try? container.decode([String: TraceraJSONValue].self) { self = .object(value) }
        else { self = .array(try container.decode([TraceraJSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .string(value): try container.encode(value)
        case let .number(value): try container.encode(value)
        case let .bool(value): try container.encode(value)
        case let .object(value): try container.encode(value)
        case let .array(value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }
}

public struct TraceraNativeBinaryImage: Codable, Sendable, Equatable {
    public let imageId: String
    public let arch: String?
    public let abi: String?
    public let name: String?
    public let loadAddress: String?
    public let sizeBytes: Int64?
    public let uuid: String?
    public let buildId: String?

    public init(
        imageId: String,
        arch: String? = nil,
        abi: String? = nil,
        name: String? = nil,
        loadAddress: String? = nil,
        sizeBytes: Int64? = nil,
        uuid: String? = nil,
        buildId: String? = nil
    ) {
        self.imageId = imageId
        self.arch = arch
        self.abi = abi
        self.name = name
        self.loadAddress = loadAddress
        self.sizeBytes = sizeBytes
        self.uuid = uuid
        self.buildId = buildId
    }

    public func toJSONValue() -> TraceraJSONValue {
        var object: [String: TraceraJSONValue] = ["imageId": .string(imageId)]
        if let arch, !arch.isEmpty { object["arch"] = .string(arch) }
        if let abi, !abi.isEmpty { object["abi"] = .string(abi) }
        if let name, !name.isEmpty { object["name"] = .string(name) }
        if let loadAddress, !loadAddress.isEmpty { object["loadAddress"] = .string(loadAddress) }
        if let sizeBytes, sizeBytes >= 0 { object["sizeBytes"] = .number(Double(sizeBytes)) }
        if let uuid, !uuid.isEmpty { object["uuid"] = .string(uuid) }
        if let buildId, !buildId.isEmpty { object["buildId"] = .string(buildId) }
        return .object(object)
    }
}

public struct TraceraBuildIdentity: Codable, Sendable, Equatable {
    public let applicationId: String
    public let applicationVersion: String
    public let buildNumber: String
    public let debugArtifactId: String?
    public let mappingId: String?
    public let nativeArchitecture: String?
    public let imageIds: [String]?
    public let binaryImages: [TraceraNativeBinaryImage]?

    public init(
        applicationId: String,
        applicationVersion: String,
        buildNumber: String,
        debugArtifactId: String? = nil,
        mappingId: String? = nil,
        nativeArchitecture: String? = nil,
        imageIds: [String]? = nil,
        binaryImages: [TraceraNativeBinaryImage]? = nil
    ) {
        self.applicationId = applicationId
        self.applicationVersion = applicationVersion
        self.buildNumber = buildNumber
        self.debugArtifactId = debugArtifactId
        self.mappingId = mappingId
        self.nativeArchitecture = nativeArchitecture
        self.imageIds = imageIds
        self.binaryImages = binaryImages
    }
}

public struct TraceraCollectionPolicyState: Codable, Sendable, Equatable {
    public let appliedRevision: Int64
    public let detailSessionSelected: Bool
    public let detailSessionSampleRate: Double
    public let localLocks: Int

    public init(appliedRevision: Int64, detailSessionSelected: Bool, detailSessionSampleRate: Double, localLocks: Int) {
        self.appliedRevision = appliedRevision
        self.detailSessionSelected = detailSessionSelected
        self.detailSessionSampleRate = detailSessionSampleRate
        self.localLocks = localLocks
    }
}

public struct TraceraRemoteCollectionPolicy: Sendable, Equatable {
    public let revision: Int64
    public let expiresAt: Int64
    public let basePerformanceEnabled: Bool
    public let networkEnabled: Bool
    public let errorEnabled: Bool
    public let behaviorCustomEnabled: Bool
    public let detailSessionSampleRate: Double
    public let ignoredPageURLPrefixes: [String]
    public let ignoredHTTPURLPrefixes: [String]
    public let ignoredErrorPatterns: [String]

    public init(revision: Int64, expiresAt: Int64, basePerformanceEnabled: Bool, networkEnabled: Bool, errorEnabled: Bool, behaviorCustomEnabled: Bool, detailSessionSampleRate: Double, ignoredPageURLPrefixes: [String], ignoredHTTPURLPrefixes: [String], ignoredErrorPatterns: [String] = []) {
        self.revision = revision
        self.expiresAt = expiresAt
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

public struct TraceraPageIdentity: Codable, Sendable, Equatable {
    public let key: String
    public let name: String?

    public init(key: String, name: String? = nil) {
        self.key = key
        self.name = name
    }
}

public struct TraceraEvent: Codable, Sendable, Equatable {
    public let eventId: String
    public let timestamp: Int64
    public let type: String
    public let name: String
    public let viewId: String?
    public let route: String?
    public let pageIdentity: TraceraPageIdentity?
    public let data: [String: TraceraJSONValue]
    public let attributes: [String: TraceraJSONValue]?

    public init(eventId: String = "event-\(UUID().uuidString.lowercased())", timestamp: Int64 = Int64(Date().timeIntervalSince1970 * 1_000), type: String, name: String, viewId: String? = nil, route: String? = nil, pageIdentity: TraceraPageIdentity? = nil, data: [String: TraceraJSONValue], attributes: [String: TraceraJSONValue]? = nil) {
        self.eventId = eventId
        self.timestamp = timestamp
        self.type = type
        self.name = name
        self.viewId = viewId
        self.route = route
        self.pageIdentity = pageIdentity
        self.data = data
        self.attributes = attributes
    }
}

public struct TraceraCollectMeta: Codable, Sendable, Equatable {
    public let sentAt: Int64
    public let sdkName: String
    public let sdkVersion: String
    public let runtimePlatform: String
    public let framework: String?
    public let sessionId: String
    public let clientId: String
    public let userId: String?
    public let userName: String?
    public let environment: String?
    public let appVersion: String?
    public let deviceType: String?
    public let deviceModel: String?
    public let os: String?
    public let browserType: String?
    public let networkType: String?
    public let screenWidth: Int?
    public let screenHeight: Int?
    public let tags: [String: TraceraJSONValue]?
    public let collectionPolicy: TraceraCollectionPolicyState?
    public let build: TraceraBuildIdentity?

    public init(sentAt: Int64, sdkName: String, sdkVersion: String, runtimePlatform: String, framework: String? = nil, sessionId: String, clientId: String, userId: String? = nil, userName: String? = nil, environment: String? = nil, appVersion: String? = nil, deviceType: String? = nil, deviceModel: String? = nil, os: String? = nil, browserType: String? = nil, networkType: String? = nil, screenWidth: Int? = nil, screenHeight: Int? = nil, tags: [String: TraceraJSONValue]? = nil, collectionPolicy: TraceraCollectionPolicyState? = nil, build: TraceraBuildIdentity? = nil) {
        self.sentAt = sentAt
        self.sdkName = sdkName
        self.sdkVersion = sdkVersion
        self.runtimePlatform = runtimePlatform
        self.framework = framework
        self.sessionId = sessionId
        self.clientId = clientId
        self.userId = userId
        self.userName = userName
        self.environment = environment
        self.appVersion = appVersion
        self.deviceType = deviceType
        self.deviceModel = deviceModel
        self.os = os
        self.browserType = browserType
        self.networkType = networkType
        self.screenWidth = screenWidth
        self.screenHeight = screenHeight
        self.tags = tags
        self.collectionPolicy = collectionPolicy
        self.build = build
    }
}

public struct TraceraEventContext: Codable, Sendable, Equatable {
    public let clientId: String
    public let sessionId: String
    public let userId: String?
    public let userName: String?
    public let environment: String?
    public let appVersion: String?
    public let networkType: String?
    public let tags: [String: TraceraJSONValue]?
    public let collectionPolicy: TraceraCollectionPolicyState?
    public let build: TraceraBuildIdentity?

    public init(clientId: String, sessionId: String, userId: String? = nil, userName: String? = nil, environment: String? = nil, appVersion: String? = nil, networkType: String? = nil, tags: [String: TraceraJSONValue]? = nil, collectionPolicy: TraceraCollectionPolicyState? = nil, build: TraceraBuildIdentity? = nil) {
        self.clientId = clientId
        self.sessionId = sessionId
        self.userId = userId
        self.userName = userName
        self.environment = environment
        self.appVersion = appVersion
        self.networkType = networkType
        self.tags = tags
        self.collectionPolicy = collectionPolicy
        self.build = build
    }
}

public struct TraceraDurableDelivery: Codable, Sendable, Equatable {
    public let schemaVersion: Int
    public let batchId: String
    public let eventIds: [String]

    public init(batchId: String, eventIds: [String]) {
        schemaVersion = 1
        self.batchId = batchId
        self.eventIds = eventIds
    }
}

public struct TraceraCollectEnvelope: Codable, Sendable, Equatable {
    public let schemaVersion: Int
    public let meta: TraceraCollectMeta
    public let events: [TraceraEvent]
    public let delivery: TraceraDurableDelivery?
    public let extensions: [String: TraceraJSONValue]?

    public init(meta: TraceraCollectMeta, events: [TraceraEvent], delivery: TraceraDurableDelivery?, extensions: [String: TraceraJSONValue]? = nil) {
        schemaVersion = 2
        self.meta = meta
        self.events = events
        self.delivery = delivery
        self.extensions = extensions
    }
}

public struct TraceraDeliveryReceipt: Codable, Sendable, Equatable {
    public let schemaVersion: Int
    public let batchId: String
    public let acceptedEventIds: [String]
    public let duplicateEventIds: [String]
    public let skippedUnsupportedEventIds: [String]
    public let rejectedInvalidEventIds: [String]

    public var terminalEventIds: Set<String> {
        Set(acceptedEventIds)
            .union(duplicateEventIds)
            .union(skippedUnsupportedEventIds)
            .union(rejectedInvalidEventIds)
    }

    public init(
        schemaVersion: Int = 1,
        batchId: String,
        acceptedEventIds: [String],
        duplicateEventIds: [String] = [],
        skippedUnsupportedEventIds: [String] = [],
        rejectedInvalidEventIds: [String] = []
    ) {
        self.schemaVersion = schemaVersion
        self.batchId = batchId
        self.acceptedEventIds = acceptedEventIds
        self.duplicateEventIds = duplicateEventIds
        self.skippedUnsupportedEventIds = skippedUnsupportedEventIds
        self.rejectedInvalidEventIds = rejectedInvalidEventIds
    }
}

public struct TraceraDurableCollectSuccess: Sendable, Equatable {
    public let receipt: TraceraDeliveryReceipt
    /// `nil` when the response carried no valid policy; keep the previous one.
    public let collectionPolicy: TraceraRemoteCollectionPolicy?
    public let diagnostics: [String]

    public init(receipt: TraceraDeliveryReceipt, collectionPolicy: TraceraRemoteCollectionPolicy?, diagnostics: [String] = []) {
        self.receipt = receipt
        self.collectionPolicy = collectionPolicy
        self.diagnostics = diagnostics
    }
}

extension String {
    private static let traceraTrimmedCharacters = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}"))

    /// The protocol counts code points; `count` would take CRLF or a combined emoji for one.
    var traceraLength: Int { unicodeScalars.count }

    var traceraTrimmed: String {
        let scalars = unicodeScalars
        guard let start = scalars.firstIndex(where: { !Self.traceraTrimmedCharacters.contains($0) }),
              let end = scalars.lastIndex(where: { !Self.traceraTrimmedCharacters.contains($0) }) else {
            return ""
        }
        return String(scalars[start ... end])
    }

    var isTraceraTrimmed: Bool {
        guard let first = unicodeScalars.first, let last = unicodeScalars.last else { return true }
        return !Self.traceraTrimmedCharacters.contains(first) && !Self.traceraTrimmedCharacters.contains(last)
    }

    func traceraPrefix(_ maximum: Int) -> String { String(unicodeScalars.prefix(maximum)) }
}

public enum TraceraProtocolError: Error, Equatable {
    case invalid(String)
}

public enum TraceraProtocolValidator {
    private enum DecodedJSONValue: Decodable {
        case null
        case bool(Bool)
        case int(Int64)
        case double(Double)
        case string(String)
        case array([DecodedJSONValue])
        case object([String: DecodedJSONValue])

        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            if container.decodeNil() { self = .null }
            else if let value = try? container.decode(Bool.self) { self = .bool(value) }
            else if let value = try? container.decode(Int64.self) { self = .int(value) }
            else if let value = try? container.decode(Double.self) { self = .double(value) }
            else if let value = try? container.decode(String.self) { self = .string(value) }
            else if let value = try? container.decode([String: DecodedJSONValue].self) { self = .object(value) }
            else { self = .array(try container.decode([DecodedJSONValue].self)) }
        }

        var foundationValue: Any {
            switch self {
            case .null: return NSNull()
            case let .bool(value): return value
            case let .int(value): return NSNumber(value: value)
            case let .double(value): return NSNumber(value: value)
            case let .string(value): return value
            case let .array(values): return values.map(\.foundationValue)
            case let .object(values): return values.mapValues(\.foundationValue)
            }
        }
    }

    private static func decodeJSONObject(data: Data) throws -> [String: Any]? {
        // Foundation's JSONSerialization silently drops U+FEFF (BOM) inside JSON strings;
        // Swift's native JSONDecoder preserves every Unicode scalar faithfully.
        let decoded = try JSONDecoder().decode(DecodedJSONValue.self, from: data)
        return decoded.foundationValue as? [String: Any]
    }

    private static let eventNames: [String: Set<String>] = [
        "lifecycle": ["app_start", "app_foreground", "app_background"],
        "view": ["page_view", "page_end", "screen_view", "screen_end"],
        "interaction": ["click", "exposure"],
        "network": ["http"],
        "performance": ["navigation", "resource", "web_vital", "custom_metric", "app_start", "screen_render"],
        "error": ["handled", "javascript", "unhandled_rejection", "console", "resource", "blank_screen", "native_crash", "anr", "app_hang"],
    ]

    public static func validateCollect(data: Data) throws {
        guard data.count <= 240 * 1_024,
              let root = try decodeJSONObject(data: data) else {
            throw TraceraProtocolError.invalid("body")
        }
        try exact(root, allowed: ["schemaVersion", "meta", "events", "pluginSignals", "extensions", "delivery"], field: "body")
        guard root["schemaVersion"] as? Int == 2,
              let meta = root["meta"] as? [String: Any],
              let events = root["events"] as? [[String: Any]], events.count <= 200 else {
            throw TraceraProtocolError.invalid("envelope")
        }
        var pluginCount = 0
        if let plugins = root["pluginSignals"] as? [String: Any] {
            pluginCount = plugins.count
            guard pluginCount <= 8 else { throw TraceraProtocolError.invalid("pluginSignals") }
            var bytes = 0
            for (name, payload) in plugins {
                try text(name, max: 80, pattern: "^[a-z][a-z0-9-]*$", field: "pluginSignals")
                guard let object = payload as? [String: Any] else { throw TraceraProtocolError.invalid("pluginSignals.\(name)") }
                try validateJSON(object, field: "pluginSignals.\(name)")
                let size = try encodedBytes(object)
                guard size <= 8 * 1_024 else { throw TraceraProtocolError.invalid("pluginSignals.\(name)") }
                bytes += size
            }
            guard bytes <= 32 * 1_024 else { throw TraceraProtocolError.invalid("pluginSignals") }
        } else if root["pluginSignals"] != nil {
            throw TraceraProtocolError.invalid("pluginSignals")
        }
        guard !events.isEmpty || pluginCount > 0 else { throw TraceraProtocolError.invalid("envelope") }
        if let extensions = root["extensions"] {
            guard let object = extensions as? [String: Any] else { throw TraceraProtocolError.invalid("extensions") }
            try validateJSON(object, field: "extensions")
            guard try encodedBytes(object) <= 16 * 1_024 else { throw TraceraProtocolError.invalid("extensions") }
        }
        try validateMeta(meta)
        for event in events { try validateEvent(event) }
        let eventIds = events.compactMap { $0["eventId"] as? String }
        guard eventIds.count == events.count, Set(eventIds).count == eventIds.count else {
            throw TraceraProtocolError.invalid("events.eventId")
        }
        if let delivery = root["delivery"] as? [String: Any] {
            try exact(delivery, allowed: ["schemaVersion", "batchId", "eventIds"], field: "delivery")
            guard delivery["schemaVersion"] as? Int == 1,
                  validText(delivery["batchId"], max: 120, pattern: identifier),
                  let ids = delivery["eventIds"] as? [String],
                  !ids.isEmpty, ids.count <= 200,
                  ids.allSatisfy({ validText($0, max: 120, pattern: identifier) }),
                  ids == eventIds else {
                throw TraceraProtocolError.invalid("delivery")
            }
            guard ["ios", "android"].contains(meta["runtimePlatform"] as? String ?? "") else {
                throw TraceraProtocolError.invalid("delivery.runtimePlatform")
            }
        } else if root["delivery"] != nil {
            throw TraceraProtocolError.invalid("delivery")
        }
        let hasNativeFailure = events.contains { event in
            event["type"] as? String == "error" && ["native_crash", "anr", "app_hang"].contains(event["name"] as? String ?? "")
        }
        if hasNativeFailure && meta["build"] == nil {
            throw TraceraProtocolError.invalid("meta.build")
        }
    }

    public static func validateReceipt(data: Data, expectedBatchId: String, requestedEventIds: [String]) throws -> TraceraDeliveryReceipt {
        guard let root = try decodeJSONObject(data: data) else {
            throw TraceraProtocolError.invalid("receipt")
        }
        // Tolerant Reader: ignore unknown additive fields in server deliveryReceipt.
        guard root["schemaVersion"] as? Int == 1,
              root["batchId"] as? String == expectedBatchId else {
            throw TraceraProtocolError.invalid("receipt")
        }
        let requestedSet = Set(requestedEventIds)
        var seenAcrossSets = Set<String>()
        func parseIdList(_ raw: Any?, required: Bool, field: String) throws -> [String] {
            guard let raw else {
                if required { throw TraceraProtocolError.invalid(field) }
                return []
            }
            guard let list = raw as? [String],
                  list.count <= 200,
                  list.allSatisfy({ validText($0, max: 120, pattern: identifier) }),
                  list.allSatisfy({ requestedSet.contains($0) }) else {
                throw TraceraProtocolError.invalid(field)
            }
            for id in list {
                guard seenAcrossSets.insert(id).inserted else {
                    throw TraceraProtocolError.invalid(field)
                }
            }
            return list
        }
        let accepted = try parseIdList(root["acceptedEventIds"], required: true, field: "receipt.acceptedEventIds")
        let duplicates = try parseIdList(root["duplicateEventIds"], required: false, field: "receipt.duplicateEventIds")
        let skipped = try parseIdList(root["skippedUnsupportedEventIds"], required: false, field: "receipt.skippedUnsupportedEventIds")
        let rejected = try parseIdList(root["rejectedInvalidEventIds"], required: false, field: "receipt.rejectedInvalidEventIds")
        guard seenAcrossSets.count <= 200 else {
            throw TraceraProtocolError.invalid("receipt")
        }
        return TraceraDeliveryReceipt(
            schemaVersion: 1,
            batchId: expectedBatchId,
            acceptedEventIds: accepted,
            duplicateEventIds: duplicates,
            skippedUnsupportedEventIds: skipped,
            rejectedInvalidEventIds: rejected
        )
    }

    public static func validateDurableCollectSuccessEnvelope(data: Data, expectedBatchId: String, requestedEventIds: [String], responseRequestId: String? = nil) throws -> TraceraDurableCollectSuccess {
        guard data.count <= 64 * 1_024,
              let root = try decodeJSONObject(data: data) else { throw TraceraProtocolError.invalid("response") }
        // Tolerant Reader: accept additive optional fields on response, result, and collectionPolicy.
        // Delivery, policy and plugin control are independent facts: only the receipt decides what
        // leaves the queue, so an unusable policy or control is reported and never voids it.
        guard root["success"] as? Bool == true, root["message"] as? String == "", root["code"] as? String == "SUCCESS", safeInteger(root["timestamp"], minimum: 1), validText(root["requestId"], max: 160), let result = root["result"] as? [String: Any] else { throw TraceraProtocolError.invalid("response") }
        guard result["schemaVersion"] as? Int == 2, let receipt = result["deliveryReceipt"] as? [String: Any] else { throw TraceraProtocolError.invalid("response.result") }
        let validatedReceipt = try validateReceipt(data: JSONSerialization.data(withJSONObject: receipt), expectedBatchId: expectedBatchId, requestedEventIds: requestedEventIds)
        if let responseRequestId, root["requestId"] as? String != responseRequestId {
            return TraceraDurableCollectSuccess(receipt: validatedReceipt, collectionPolicy: nil, diagnostics: ["RESPONSE_REQUEST_ID_MISMATCH"])
        }
        var diagnostics: [String] = []
        let policy = try? parseRemotePolicy(result)
        if policy == nil { diagnostics.append("COLLECTION_POLICY_REJECTED") }
        if (try? validatePluginControls(result)) == nil { diagnostics.append("PLUGIN_CONTROLS_REJECTED") }
        return TraceraDurableCollectSuccess(receipt: validatedReceipt, collectionPolicy: policy, diagnostics: diagnostics)
    }

    private static func validatePluginControls(_ result: [String: Any]) throws {
        guard let plugins = result["pluginControls"] as? [String: Any],
              plugins.count <= 8,
              try encodedBytes(plugins) <= 32 * 1_024 else { throw TraceraProtocolError.invalid("response.result.pluginControls") }
        for (name, payload) in plugins {
            guard validText(name, max: 80, pattern: "^[a-z][a-z0-9-]*$"), let object = payload as? [String: Any] else { throw TraceraProtocolError.invalid("response.result.pluginControls") }
            try validateJSON(object, field: "response.result.pluginControls.\(name)")
        }
    }

    /// Whether a breadcrumb may carry this `data`; one that may not would reject its whole error.
    static func acceptsBreadcrumbData(_ data: [String: TraceraJSONValue]) -> Bool {
        guard let encoded = try? JSONEncoder().encode(data),
              let object = try? decodeJSONObject(data: encoded),
              (try? validateJSON(object, field: "event.data.breadcrumbs.data")) != nil,
              let size = try? encodedBytes(object) else { return false }
        return size <= 1_024
    }

    private static func parseRemotePolicy(_ result: [String: Any]) throws -> TraceraRemoteCollectionPolicy {
        guard let policy = result["collectionPolicy"] as? [String: Any] else { throw TraceraProtocolError.invalid("response.result.collectionPolicy") }
        guard policy["schemaVersion"] as? Int == 2, safeInteger(policy["revision"], minimum: 1), safeInteger(policy["expiresAt"], minimum: 1), policy["basePerformanceEnabled"] is Bool, policy["networkEnabled"] is Bool, policy["errorEnabled"] is Bool, policy["behaviorCustomEnabled"] is Bool, finite(policy["detailSessionSampleRate"], minimum: 0, maximum: 1) else { throw TraceraProtocolError.invalid("response.result.collectionPolicy") }
        guard let pagePrefixValues = policy["ignoredPageUrlPrefixes"] as? [Any],
              pagePrefixValues.count <= 64 else {
            throw TraceraProtocolError.invalid("response.result.collectionPolicy.ignoredPageUrlPrefixes")
        }
        guard let httpPrefixValues = policy["ignoredHttpUrlPrefixes"] as? [Any],
              httpPrefixValues.count <= 64 else {
            throw TraceraProtocolError.invalid("response.result.collectionPolicy.ignoredHttpUrlPrefixes")
        }
        guard let revision = policy["revision"] as? NSNumber,
              let expiresAt = policy["expiresAt"] as? NSNumber,
              let basePerformanceEnabled = policy["basePerformanceEnabled"] as? Bool,
              let networkEnabled = policy["networkEnabled"] as? Bool,
              let errorEnabled = policy["errorEnabled"] as? Bool,
              let behaviorCustomEnabled = policy["behaviorCustomEnabled"] as? Bool,
              let detailSessionSampleRate = policy["detailSessionSampleRate"] as? NSNumber else {
            throw TraceraProtocolError.invalid("response.result.collectionPolicy")
        }
        let ignoredErrorPatterns: [String]
        if let rawPatterns = policy["ignoredErrorPatterns"] {
            guard let values = rawPatterns as? [String], values.count <= 64, values.allSatisfy({ validText($0, max: 200) }) else {
                throw TraceraProtocolError.invalid("response.result.collectionPolicy.ignoredErrorPatterns")
            }
            ignoredErrorPatterns = values
        } else {
            ignoredErrorPatterns = []
        }
        return TraceraRemoteCollectionPolicy(
            revision: revision.int64Value,
            expiresAt: expiresAt.int64Value,
            basePerformanceEnabled: basePerformanceEnabled,
            networkEnabled: networkEnabled,
            errorEnabled: errorEnabled,
            behaviorCustomEnabled: behaviorCustomEnabled,
            detailSessionSampleRate: detailSessionSampleRate.doubleValue,
            // One unusable prefix only loses itself, not the rest of the policy.
            ignoredPageURLPrefixes: pagePrefixValues.compactMap { validText($0, max: 2_000) ? $0 as? String : nil },
            ignoredHTTPURLPrefixes: httpPrefixValues.compactMap { validHTTPURL($0) ? $0 as? String : nil },
            ignoredErrorPatterns: ignoredErrorPatterns
        )
    }

    private static func validateMeta(_ value: [String: Any]) throws {
        try exact(value, allowed: ["sentAt", "sdkName", "sdkVersion", "runtimePlatform", "framework", "sessionId", "clientId", "userId", "userName", "environment", "appVersion", "deviceType", "deviceModel", "os", "browserType", "networkType", "screenWidth", "screenHeight", "tags", "attribution", "collectionPolicy", "build"], field: "meta")
        guard safeInteger(value["sentAt"], minimum: 1),
              validText(value["sdkName"], max: 120, pattern: "^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$"),
              validText(value["sdkVersion"], max: 80),
              let platform = value["runtimePlatform"] as? String,
              ["web", "ios", "android", "wechat_miniapp", "wechat_minigame"].contains(platform),
              validText(value["sessionId"], max: 120, pattern: identifier),
              validText(value["clientId"], max: 120, pattern: identifier) else {
            throw TraceraProtocolError.invalid("meta")
        }
        for (key, maximum) in [("framework", 80), ("userId", 200), ("userName", 200), ("environment", 80), ("appVersion", 128), ("deviceType", 120), ("deviceModel", 120), ("os", 120), ("browserType", 120), ("networkType", 80)] {
            if let candidate = value[key], !validText(candidate, max: maximum) { throw TraceraProtocolError.invalid("meta.\(key)") }
        }
        for key in ["screenWidth", "screenHeight"] where value[key] != nil {
            guard safeInteger(value[key], minimum: 0, maximum: 100_000) else { throw TraceraProtocolError.invalid("meta.\(key)") }
        }
        if let tags = value["tags"] {
            guard let object = tags as? [String: Any] else { throw TraceraProtocolError.invalid("meta.tags") }
            try validateJSON(object, field: "meta.tags")
        }
        if let attribution = value["attribution"] {
            guard let object = attribution as? [String: Any] else { throw TraceraProtocolError.invalid("meta.attribution") }
            try exact(object, allowed: ["source", "medium", "campaign", "content", "term"], field: "meta.attribution")
            guard validText(object["source"], max: 120) else { throw TraceraProtocolError.invalid("meta.attribution.source") }
            for key in ["medium", "campaign", "content", "term"] where object[key] != nil {
                guard validText(object[key], max: 120) else { throw TraceraProtocolError.invalid("meta.attribution.\(key)") }
            }
            guard try encodedBytes(object) <= 1_024 else { throw TraceraProtocolError.invalid("meta.attribution") }
        }
        if let policy = value["collectionPolicy"] as? [String: Any] {
            try exact(policy, allowed: ["appliedRevision", "detailSessionSelected", "detailSessionSampleRate", "localLocks"], field: "meta.collectionPolicy")
            guard safeInteger(policy["appliedRevision"]), policy["detailSessionSelected"] is Bool,
                  finite(policy["detailSessionSampleRate"], minimum: 0, maximum: 1), safeInteger(policy["localLocks"]) else {
                throw TraceraProtocolError.invalid("meta.collectionPolicy")
            }
        } else if value["collectionPolicy"] != nil {
            throw TraceraProtocolError.invalid("meta.collectionPolicy")
        }
        if let build = value["build"] as? [String: Any] {
            try exact(build, allowed: ["applicationId", "applicationVersion", "buildNumber", "debugArtifactId", "mappingId", "nativeArchitecture", "imageIds", "binaryImages"], field: "meta.build")
            guard validText(build["applicationId"], max: 200), validText(build["applicationVersion"], max: 80), validText(build["buildNumber"], max: 80) else { throw TraceraProtocolError.invalid("meta.build") }
            if let id = build["debugArtifactId"], !validText(id, max: 120, pattern: identifier) { throw TraceraProtocolError.invalid("meta.build.debugArtifactId") }
            if let mappingId = build["mappingId"], !validText(mappingId, max: 120, pattern: identifier) { throw TraceraProtocolError.invalid("meta.build.mappingId") }
            if let architecture = build["nativeArchitecture"], !validText(architecture, max: 80) { throw TraceraProtocolError.invalid("meta.build.nativeArchitecture") }
            if let ids = build["imageIds"] {
                guard let list = ids as? [String], list.count <= 64, Set(list).count == list.count, list.allSatisfy({ validText($0, max: 160) }) else { throw TraceraProtocolError.invalid("meta.build.imageIds") }
            }
            if let images = build["binaryImages"] {
                try validateBinaryImages(images, field: "meta.build.binaryImages")
            }
        } else if value["build"] != nil {
            throw TraceraProtocolError.invalid("meta.build")
        }
    }

    private static func validateEvent(_ value: [String: Any]) throws {
        try exact(value, allowed: ["eventId", "timestamp", "type", "name", "pageUrl", "pageIdentity", "viewId", "route", "data", "attributes", "attachments"], field: "event")
        guard validText(value["eventId"], max: 120, pattern: identifier), safeInteger(value["timestamp"], minimum: 1),
              let type = value["type"] as? String,
              let name = value["name"] as? String,
              let data = value["data"] as? [String: Any] else {
            throw TraceraProtocolError.invalid("event")
        }
        guard ["lifecycle", "view", "interaction", "network", "performance", "error", "custom"].contains(type), validText(name, max: 120, pattern: identifier) else { throw TraceraProtocolError.invalid("event.name") }
        if type != "custom" && eventNames[type]?.contains(name) != true {
            throw TraceraProtocolError.invalid("event.name")
        }
        if type == "view" && ["page_view", "page_end", "screen_view", "screen_end"].contains(name) {
            guard validText(value["viewId"], max: 120, pattern: identifier) else { throw TraceraProtocolError.invalid("event.viewId") }
        }
        if type == "view" && ["page_view", "page_end"].contains(name) && value["route"] == nil && value["pageUrl"] == nil {
            throw TraceraProtocolError.invalid("event.route")
        }
        if let pageURL = value["pageUrl"], !validHTTPURL(pageURL) { throw TraceraProtocolError.invalid("event.pageUrl") }
        if let viewId = value["viewId"], !validText(viewId, max: 120, pattern: identifier) { throw TraceraProtocolError.invalid("event.viewId") }
        if let route = value["route"], !validText(route, max: 2_000) { throw TraceraProtocolError.invalid("event.route") }
        if let pageIdentity = value["pageIdentity"] {
            guard value["viewId"] != nil, value["pageUrl"] != nil || value["route"] != nil,
                  let identity = pageIdentity as? [String: Any] else {
                throw TraceraProtocolError.invalid("event.pageIdentity")
            }
            try exact(identity, allowed: ["key", "name"], field: "event.pageIdentity")
            guard validText(identity["key"], max: 240),
                  identity["name"] == nil || validText(identity["name"], max: 120) else {
                throw TraceraProtocolError.invalid("event.pageIdentity")
            }
        }
        if type == "custom" {
            try validateJSON(data, field: "event.data")
        } else {
            try validateStructuredJSON(data, field: "event.data")
        }
        if let attributes = value["attributes"] {
            guard let object = attributes as? [String: Any] else { throw TraceraProtocolError.invalid("event.attributes") }
            try validateJSON(object, field: "event.attributes")
            guard try encodedBytes(object) <= 8 * 1_024 else { throw TraceraProtocolError.invalid("event.attributes") }
        }
        if let attachments = value["attachments"] {
            guard type == "error", let list = attachments as? [[String: Any]], list.count <= 8 else { throw TraceraProtocolError.invalid("event.attachments") }
            for attachment in list {
                try exact(attachment, allowed: ["type", "artifactId"], field: "event.attachments")
                guard attachment["type"] as? String == "record_screen", validText(attachment["artifactId"], max: 120, pattern: identifier) else { throw TraceraProtocolError.invalid("event.attachments") }
            }
        }
        try validateEventData(type: type, name: name, data: data)
        let encoded = try JSONSerialization.data(withJSONObject: value)
        if encoded.count > 64 * 1_024 { throw TraceraProtocolError.invalid("event.bytes") }
    }

    private static func validateEventData(type: String, name: String, data: [String: Any]) throws {
        let field = "event.data"
        func allowed(_ keys: Set<String>) throws { try exact(data, allowed: keys, field: field) }
        switch (type, name) {
        case ("lifecycle", "app_start"):
            try allowed(["startKind", "reason"])
            guard ["cold", "warm", "unknown"].contains(data["startKind"] as? String ?? "") else { throw TraceraProtocolError.invalid(field) }
            if let reason = data["reason"], !validText(reason, max: 120) { throw TraceraProtocolError.invalid(field) }
        case ("lifecycle", _):
            try allowed(["startKind", "reason"])
            guard data["startKind"] == nil else { throw TraceraProtocolError.invalid(field) }
            if let reason = data["reason"], !validText(reason, max: 120) { throw TraceraProtocolError.invalid(field) }
        case ("view", "page_view"):
            try allowed(["navigationType", "referrer"])
            guard validText(data["navigationType"], max: 80) else { throw TraceraProtocolError.invalid(field) }
            if let referrer = data["referrer"], !validHTTPURL(referrer) { throw TraceraProtocolError.invalid(field) }
        case ("view", "page_end"):
            try allowed(["durationMs", "reason"])
            guard finite(data["durationMs"], minimum: 0), ["navigation", "pagehide", "bfcache", "session_reset", "destroy"].contains(data["reason"] as? String ?? "") else { throw TraceraProtocolError.invalid(field) }
        case ("view", "screen_view"):
            try allowed(["screenName"])
            guard validText(data["screenName"], max: 200) else { throw TraceraProtocolError.invalid(field) }
        case ("view", "screen_end"):
            try allowed(["screenName", "durationMs", "reason"])
            guard validText(data["screenName"], max: 200), finite(data["durationMs"], minimum: 0), ["navigation", "background", "unload", "session_reset", "destroy"].contains(data["reason"] as? String ?? "") else { throw TraceraProtocolError.invalid(field) }
        case ("interaction", "click"):
            try allowed(["trackingId", "trackingName", "trackingIdSource", "targetTag", "targetId", "targetPath"])
            guard validText(data["trackingId"], max: 220), validText(data["trackingName"], max: 255), ["explicit", "registered"].contains(data["trackingIdSource"] as? String ?? "") else { throw TraceraProtocolError.invalid(field) }
            for (key, maximum) in [("targetTag", 40), ("targetId", 220), ("targetPath", 1_000)] where data[key] != nil && !validText(data[key], max: maximum) { throw TraceraProtocolError.invalid(field) }
        case ("interaction", "exposure"):
            try allowed(["trackingId", "trackingName", "threshold", "durationMs"])
            guard validText(data["trackingId"], max: 220), validText(data["trackingName"], max: 255), finite(data["threshold"], minimum: 0, maximum: 1), finite(data["durationMs"], minimum: 0) else { throw TraceraProtocolError.invalid(field) }
        case ("network", "http"):
            try allowed(["url", "method", "status", "durationMs", "transportState", "outcome", "outcomeSource", "outcomeMessage", "requestId", "traceId", "responseSize"])
            guard validHTTPURL(data["url"]), validText(data["method"], max: 16, pattern: "^[A-Z]+$"), (data["status"] is NSNull || safeInteger(data["status"], maximum: 599)), finite(data["durationMs"], minimum: 0), ["completed", "network_error", "timeout", "aborted"].contains(data["transportState"] as? String ?? ""), ["success", "failure"].contains(data["outcome"] as? String ?? ""), ["sdk_default", "sdk_default_after_hook_failure", "check_request"].contains(data["outcomeSource"] as? String ?? "") else { throw TraceraProtocolError.invalid(field) }
            for key in ["outcomeMessage", "requestId", "traceId"] where data[key] != nil && !validText(data[key], max: 300) { throw TraceraProtocolError.invalid(field) }
            if data["responseSize"] != nil && !safeInteger(data["responseSize"]) { throw TraceraProtocolError.invalid(field) }
        case ("performance", "navigation"):
            try allowed(["durationMs", "domParseMs"])
            guard finite(data["durationMs"], minimum: Double.leastNonzeroMagnitude), finite(data["domParseMs"], minimum: 0) else { throw TraceraProtocolError.invalid(field) }
        case ("performance", "resource"):
            try allowed(["url", "durationMs", "initiatorType", "transferSize"])
            guard validHTTPURL(data["url"]), finite(data["durationMs"], minimum: 0), validText(data["initiatorType"], max: 80), safeInteger(data["transferSize"]) else { throw TraceraProtocolError.invalid(field) }
        case ("performance", "web_vital"):
            try allowed(["metricId", "metricName", "value", "unit"])
            guard validText(data["metricId"], max: 120, pattern: identifier), ["FCP", "LCP", "CLS", "INP", "TTFB"].contains(data["metricName"] as? String ?? ""), finite(data["value"], minimum: 0), ["ms", "score"].contains(data["unit"] as? String ?? "") else { throw TraceraProtocolError.invalid(field) }
        case ("performance", "custom_metric"):
            try allowed(["metricName", "value", "unit"])
            guard validText(data["metricName"], max: 120, pattern: identifier), finite(data["value"]) else { throw TraceraProtocolError.invalid(field) }
            if data["unit"] != nil && !validText(data["unit"], max: 40) { throw TraceraProtocolError.invalid(field) }
        case ("performance", "app_start"):
            try allowed(["startKind", "durationMs"])
            guard ["cold", "warm", "unknown"].contains(data["startKind"] as? String ?? ""), finite(data["durationMs"], minimum: Double.leastNonzeroMagnitude) else { throw TraceraProtocolError.invalid(field) }
        case ("performance", "screen_render"):
            try allowed(["screenName", "durationMs", "milestone"])
            guard validText(data["screenName"], max: 200), finite(data["durationMs"], minimum: 0), ["first_frame", "interactive"].contains(data["milestone"] as? String ?? "") else { throw TraceraProtocolError.invalid(field) }
        case ("error", "handled"), ("error", "javascript"), ("error", "unhandled_rejection"):
            try allowed(["severity", "errorName", "message", "stack", "sourceUrl", "line", "column", "bundlePath", "debugId", "frames", "causes", "breadcrumbs", "fingerprint"])
            try validateError(data, field: field)
            try validateErrorBreadcrumbsAndFingerprint(data, field: field)
        case ("error", "console"):
            try allowed(["severity", "message", "errorName", "stack", "sourceUrl", "line", "column", "bundlePath", "debugId", "frames", "causes", "breadcrumbs", "fingerprint"])
            if data["errorName"] != nil && !validText(data["errorName"], max: 160) { throw TraceraProtocolError.invalid(field) }
            try validateErrorDetails(data, field: field)
            try validateErrorBreadcrumbsAndFingerprint(data, field: field)
        case ("error", "resource"):
            try allowed(["severity", "tagName", "sourceUrl", "breadcrumbs", "fingerprint"])
            guard validSeverity(data["severity"]), validText(data["tagName"], max: 40) else { throw TraceraProtocolError.invalid(field) }
            if data["sourceUrl"] != nil && !validHTTPURL(data["sourceUrl"]) { throw TraceraProtocolError.invalid(field) }
            try validateErrorBreadcrumbsAndFingerprint(data, field: field)
        case ("error", "blank_screen"):
            try allowed(["severity", "emptyRatio", "hits", "skeleton", "breadcrumbs", "fingerprint"])
            guard validSeverity(data["severity"]), finite(data["emptyRatio"], minimum: 0, maximum: 1) else { throw TraceraProtocolError.invalid(field) }
            try validateErrorBreadcrumbsAndFingerprint(data, field: field)
        case ("error", "native_crash"), ("error", "anr"), ("error", "app_hang"):
            try validateNativeFailure(data, field: field)
        case ("custom", _):
            break
        default:
            throw TraceraProtocolError.invalid(field)
        }
    }

    private static func validateError(_ data: [String: Any], field: String) throws {
        guard validText(data["errorName"], max: 160) else { throw TraceraProtocolError.invalid(field) }
        try validateErrorDetails(data, field: field)
    }

    private static func validateErrorDetails(_ data: [String: Any], field: String) throws {
        guard validSeverity(data["severity"]), validBoundedString(data["message"], max: 2_000) else { throw TraceraProtocolError.invalid(field) }
        if data["stack"] != nil && !validBoundedString(data["stack"], max: 16_000) { throw TraceraProtocolError.invalid(field) }
        let location = ["sourceUrl", "line", "column"].filter { data[$0] != nil }
        if !location.isEmpty && (location.count != 3 || !validHTTPURL(data["sourceUrl"]) || !safeInteger(data["line"], minimum: 1) || !safeInteger(data["column"])) { throw TraceraProtocolError.invalid(field) }
        if let bundlePath = data["bundlePath"], !validText(bundlePath, max: 1_000) { throw TraceraProtocolError.invalid("\(field).bundlePath") }
        if let debugId = data["debugId"], !validText(debugId, max: 120) { throw TraceraProtocolError.invalid("\(field).debugId") }
        if let frames = data["frames"] {
            guard let list = frames as? [[String: Any]], list.count <= 64 else { throw TraceraProtocolError.invalid("\(field).frames") }
            for frame in list {
                try exact(frame, allowed: ["file", "bundlePath", "functionName", "line", "column", "debugId"], field: "\(field).frames")
                if let file = frame["file"], !validText(file, max: 1_000) { throw TraceraProtocolError.invalid("\(field).frames") }
                if let bundlePath = frame["bundlePath"], !validText(bundlePath, max: 1_000) { throw TraceraProtocolError.invalid("\(field).frames") }
                if let fn = frame["functionName"], !validText(fn, max: 300) { throw TraceraProtocolError.invalid("\(field).frames") }
                if let line = frame["line"], !safeInteger(line, minimum: 1) { throw TraceraProtocolError.invalid("\(field).frames") }
                if let column = frame["column"], !safeInteger(column, minimum: 0) { throw TraceraProtocolError.invalid("\(field).frames") }
                if let debugId = frame["debugId"], !validText(debugId, max: 120) { throw TraceraProtocolError.invalid("\(field).frames") }
            }
        }
        if let causes = data["causes"] {
            guard let list = causes as? [[String: Any]], list.count <= 3 else { throw TraceraProtocolError.invalid(field) }
            for cause in list {
                try exact(cause, allowed: ["errorName", "message", "stack"], field: field)
                guard validText(cause["errorName"], max: 160), validBoundedString(cause["message"], max: 2_000), cause["stack"] == nil || validBoundedString(cause["stack"], max: 16_000) else { throw TraceraProtocolError.invalid(field) }
            }
        }
    }

    private static func validateErrorBreadcrumbsAndFingerprint(_ data: [String: Any], field: String) throws {
        if let breadcrumbs = data["breadcrumbs"] {
            guard let list = breadcrumbs as? [[String: Any]], list.count <= 30 else {
                throw TraceraProtocolError.invalid("\(field).breadcrumbs")
            }
            for crumb in list {
                try exact(crumb, allowed: ["timestamp", "category", "message", "level", "data"], field: "\(field).breadcrumbs")
                guard safeInteger(crumb["timestamp"], minimum: 1),
                      ["navigation", "click", "http", "console", "lifecycle", "custom"].contains(crumb["category"] as? String ?? ""),
                      validBoundedString(crumb["message"], max: 300),
                      crumb["level"] == nil || ["info", "warning", "error"].contains(crumb["level"] as? String ?? "") else {
                    throw TraceraProtocolError.invalid("\(field).breadcrumbs")
                }
                if let extra = crumb["data"] {
                    guard let obj = extra as? [String: Any] else {
                        throw TraceraProtocolError.invalid("\(field).breadcrumbs.data")
                    }
                    try validateJSON(obj, field: "\(field).breadcrumbs.data")
                    guard (try? encodedBytes(obj)) ?? Int.max <= 1_024 else {
                        throw TraceraProtocolError.invalid("\(field).breadcrumbs.data")
                    }
                }
            }
        }
        if let fingerprint = data["fingerprint"] {
            guard let list = fingerprint as? [String], !list.isEmpty, list.count <= 8,
                  list.allSatisfy({ validText($0, max: 160) }) else {
                throw TraceraProtocolError.invalid("\(field).fingerprint")
            }
        }
    }

    private static func validateBinaryImages(_ value: Any, field: String) throws {
        guard let list = value as? [[String: Any]], list.count <= 256 else {
            throw TraceraProtocolError.invalid(field)
        }
        for image in list {
            try exact(image, allowed: ["imageId", "arch", "abi", "name", "loadAddress", "sizeBytes", "uuid", "buildId"], field: field)
            guard validText(image["imageId"], max: 160),
                  image["arch"] == nil || validText(image["arch"], max: 80),
                  image["abi"] == nil || validText(image["abi"], max: 80),
                  image["name"] == nil || validText(image["name"], max: 240),
                  image["loadAddress"] == nil || validText(image["loadAddress"], max: 40, pattern: "^(?:0x)?[a-fA-F0-9]+$"),
                  image["sizeBytes"] == nil || safeInteger(image["sizeBytes"], minimum: 0),
                  image["uuid"] == nil || validText(image["uuid"], max: 80),
                  image["buildId"] == nil || validText(image["buildId"], max: 120) else {
                throw TraceraProtocolError.invalid(field)
            }
        }
    }

    private static func validateNativeFailure(_ data: [String: Any], field: String) throws {
        try exact(data, allowed: ["severity", "errorName", "message", "mechanism", "durationMs", "crashedThreadId", "crashReportId", "mappingId", "binaryImages", "threads", "breadcrumbs", "fingerprint", "exitReason", "exitStatus", "importance", "pssKb", "rssKb"], field: field)
        try validateErrorBreadcrumbsAndFingerprint(data, field: field)
        if let exitReason = data["exitReason"], !validText(exitReason, max: 80) { throw TraceraProtocolError.invalid("\(field).exitReason") }
        if let exitStatus = data["exitStatus"], !safeInteger(exitStatus, minimum: -1_000_000, maximum: 1_000_000) { throw TraceraProtocolError.invalid("\(field).exitStatus") }
        if let importance = data["importance"], !safeInteger(importance, minimum: 0, maximum: 100_000) { throw TraceraProtocolError.invalid("\(field).importance") }
        if let pssKb = data["pssKb"], !safeInteger(pssKb, minimum: 0) { throw TraceraProtocolError.invalid("\(field).pssKb") }
        if let rssKb = data["rssKb"], !safeInteger(rssKb, minimum: 0) { throw TraceraProtocolError.invalid("\(field).rssKb") }
        guard ["error", "fatal"].contains(data["severity"] as? String ?? ""), validText(data["errorName"], max: 160), validBoundedString(data["message"], max: 2_000), validText(data["mechanism"], max: 80, pattern: identifier), data["durationMs"] == nil || finite(data["durationMs"], minimum: 0), data["crashedThreadId"] == nil || validText(data["crashedThreadId"], max: 120), data["crashReportId"] == nil || validText(data["crashReportId"], max: 120, pattern: identifier), data["mappingId"] == nil || validText(data["mappingId"], max: 120, pattern: identifier), let threads = data["threads"] as? [[String: Any]], !threads.isEmpty, threads.count <= 32 else { throw TraceraProtocolError.invalid(field) }
        if let binaryImages = data["binaryImages"] {
            try validateBinaryImages(binaryImages, field: "\(field).binaryImages")
        }
        var threadIds = Set<String>()
        for thread in threads {
            try exact(thread, allowed: ["id", "name", "crashed", "stack", "frames"], field: field)
            guard let id = thread["id"] as? String, validText(id, max: 120, pattern: identifier), threadIds.insert(id).inserted, thread["name"] == nil || validText(thread["name"], max: 160), thread["crashed"] == nil || thread["crashed"] is Bool else { throw TraceraProtocolError.invalid(field) }
            if thread["stack"] != nil && !validBoundedString(thread["stack"], max: 32_000) { throw TraceraProtocolError.invalid(field) }
            if let frames = thread["frames"] {
                guard let list = frames as? [[String: Any]], list.count <= 128 else { throw TraceraProtocolError.invalid(field) }
                for frame in list {
                    try exact(frame, allowed: ["instructionAddress", "imageId", "symbol", "file", "line", "column", "inApp", "imageAddress", "symbolAddress"], field: field)
                    guard validText(frame["instructionAddress"], max: 40, pattern: "^(?:0x)?[a-fA-F0-9]+$"),
                          frame["imageId"] == nil || validText(frame["imageId"], max: 160),
                          frame["symbol"] == nil || validText(frame["symbol"], max: 500),
                          frame["file"] == nil || validText(frame["file"], max: 1_000),
                          frame["line"] == nil || safeInteger(frame["line"], minimum: 1),
                          frame["column"] == nil || safeInteger(frame["column"], minimum: 0),
                          frame["inApp"] == nil || frame["inApp"] is Bool,
                          frame["imageAddress"] == nil || validText(frame["imageAddress"], max: 40, pattern: "^(?:0x)?[a-fA-F0-9]+$"),
                          frame["symbolAddress"] == nil || validText(frame["symbolAddress"], max: 40, pattern: "^(?:0x)?[a-fA-F0-9]+$") else {
                        throw TraceraProtocolError.invalid(field)
                    }
                }
            }
            guard thread["stack"] != nil || thread["frames"] != nil else { throw TraceraProtocolError.invalid(field) }
        }
        if let crashed = data["crashedThreadId"] as? String, !threadIds.contains(crashed) { throw TraceraProtocolError.invalid(field) }
    }

    private static func exact(_ value: [String: Any], allowed: Set<String>, field: String) throws {
        if value.keys.contains(where: { !allowed.contains($0) }) { throw TraceraProtocolError.invalid(field) }
    }

    private static let identifier = "^[A-Za-z0-9][A-Za-z0-9._:-]*$"

    private static func text(_ value: Any?, max: Int, pattern: String? = nil, field: String) throws {
        guard validText(value, max: max, pattern: pattern) else { throw TraceraProtocolError.invalid(field) }
    }

    private static func validText(_ value: Any?, max: Int, pattern: String? = nil) -> Bool {
        guard let value = value as? String, !value.isEmpty, value.isTraceraTrimmed, value.traceraLength <= max, value.unicodeScalars.allSatisfy({ $0.value > 31 && $0.value != 127 }) else { return false }
        guard let pattern else { return true }
        return value.range(of: pattern, options: .regularExpression) != nil
    }

    private static func validBoundedString(_ value: Any?, max: Int) -> Bool {
        guard let value = value as? String else { return false }
        return value.traceraLength <= max
    }

    private static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let result = number.doubleValue
        return result.isFinite ? result : nil
    }

    private static func finite(_ value: Any?, minimum: Double? = nil, maximum: Double? = nil) -> Bool {
        guard let value = number(value), minimum.map({ value >= $0 }) ?? true, maximum.map({ value <= $0 }) ?? true else { return false }
        return true
    }

    private static func safeInteger(_ value: Any?, minimum: Double = 0, maximum: Double = 9_007_199_254_740_991) -> Bool {
        guard let value = number(value), value.rounded() == value, value >= minimum, value <= maximum else { return false }
        return true
    }

    private static func validHTTPURL(_ value: Any?) -> Bool {
        guard let value = value as? String, validText(value, max: 2_000), let components = URLComponents(string: value), let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme), components.host != nil, components.user == nil, components.password == nil, components.query == nil, components.fragment == nil else { return false }
        return true
    }

    private static func validSeverity(_ value: Any?) -> Bool {
        ["warning", "error", "fatal"].contains(value as? String ?? "")
    }

    private static func validateJSON(
        _ value: Any,
        field: String,
        depth: Int = 0,
        keys: inout Int,
        maxDepth: Int = 6,
        maxKeys: Int = 64,
        maxArrayLength: Int = 100,
        maxStringCharacters: Int = 4_000
    ) throws {
        guard depth <= maxDepth else { throw TraceraProtocolError.invalid(field) }
        switch value {
        case is NSNull, is Bool:
            return
        case let number as NSNumber:
            guard CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return }
        case let string as String:
            guard string.traceraLength <= maxStringCharacters else { throw TraceraProtocolError.invalid(field) }
        case let array as [Any]:
            guard array.count <= maxArrayLength else { throw TraceraProtocolError.invalid(field) }
            for item in array {
                try validateJSON(
                    item,
                    field: field,
                    depth: depth + 1,
                    keys: &keys,
                    maxDepth: maxDepth,
                    maxKeys: maxKeys,
                    maxArrayLength: maxArrayLength,
                    maxStringCharacters: maxStringCharacters
                )
            }
        case let object as [String: Any]:
            for (key, item) in object {
                keys += 1
                guard keys <= maxKeys, validText(key, max: 120) else { throw TraceraProtocolError.invalid(field) }
                try validateJSON(
                    item,
                    field: field,
                    depth: depth + 1,
                    keys: &keys,
                    maxDepth: maxDepth,
                    maxKeys: maxKeys,
                    maxArrayLength: maxArrayLength,
                    maxStringCharacters: maxStringCharacters
                )
            }
        default:
            throw TraceraProtocolError.invalid(field)
        }
    }

    private static func validateJSON(_ value: Any, field: String) throws {
        var keys = 0
        try validateJSON(value, field: field, keys: &keys)
    }

    private static func validateStructuredJSON(_ value: Any, field: String) throws {
        var keys = 0
        try validateJSON(
            value,
            field: field,
            keys: &keys,
            maxDepth: 8,
            maxKeys: 4_096,
            maxArrayLength: 256,
            maxStringCharacters: 32_000
        )
    }

    private static func encodedBytes(_ value: Any) throws -> Int {
        try JSONSerialization.data(withJSONObject: value).count
    }
}
