import Foundation

#if canImport(ObjectiveC)
@objcMembers
public final class TRCTracera: NSObject {
    private let client: TraceraClient

    private init(client: TraceraClient) {
        self.client = client
        super.init()
    }

    public static func start(serverURL: URL, accessKey: String) throws -> TRCTracera {
        TRCTracera(client: try TraceraClient(options: TraceraOptions(serverURL: serverURL, authentication: .tracera(accessKey: accessKey))))
    }

    @discardableResult
    public func captureEvent(_ name: String) -> String? { client.captureEvent(name: name) }

    @discardableResult
    public func captureError(_ error: NSError) -> String? { client.capture(error: error) }

    @discardableResult
    public func captureMetric(_ name: String, value: Double, unit: String?) -> String? {
        client.captureMetric(name: name, value: value, unit: unit)
    }

    public func setUser(_ identifier: String?, name: String?) { client.setUser(id: identifier, name: name) }

    public func clearUser() { client.clearUser() }

    public func addBreadcrumb(_ category: String, message: String) {
        client.addBreadcrumb(category: category, message: message, level: "info")
    }

    public func addBreadcrumb(_ category: String, message: String, level: String?) {
        client.addBreadcrumb(category: category, message: message, level: level)
    }

    public func optOut() { client.optOut() }

    public func optIn() { client.optIn() }

    public func isOptedOut() -> Bool { client.isOptedOut() }

    public func screenView(_ name: String) { _ = client.screenView(name) }

    public func flush(_ completion: @escaping () -> Void) {
        Task {
            await client.flush()
            completion()
        }
    }

    public func close(_ completion: @escaping () -> Void) {
        Task {
            await client.close()
            completion()
        }
    }
}
#endif
