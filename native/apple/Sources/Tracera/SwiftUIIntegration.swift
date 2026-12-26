#if canImport(SwiftUI)
import SwiftUI

private struct TraceraScreenViewModifier: ViewModifier {
    let route: String
    let name: String?
    let client: TraceraClient?

    @State private var activeScreenId: String?

    func body(content: Content) -> some View {
        content
            .onAppear {
                guard activeScreenId == nil else { return }
                let target = client ?? TraceraClient.currentActiveClient
                activeScreenId = target?.enterScreen(route, name: name)
            }
            .traceraOnRouteChange(route) { nextRoute in
                guard let previousId = activeScreenId else { return }
                let target = client ?? TraceraClient.currentActiveClient
                _ = target?.exitScreen(previousId, reason: "navigation")
                activeScreenId = target?.enterScreen(nextRoute, name: name)
            }
            .onDisappear {
                guard let screenId = activeScreenId else { return }
                activeScreenId = nil
                let target = client ?? TraceraClient.currentActiveClient
                _ = target?.exitScreen(screenId, reason: "navigation")
            }
    }
}

private extension View {
    @ViewBuilder
    func traceraOnRouteChange(_ route: String, perform action: @escaping (String) -> Void) -> some View {
        if #available(iOS 17.0, macOS 14.0, *) {
            onChange(of: route) { _, newValue in
                action(newValue)
            }
        } else {
            onChange(of: route, perform: action)
        }
    }
}

public extension View {
    /// Reports a `view/screen_view` when this SwiftUI view appears and closes the matching
    /// view with `view/screen_end` on disappear (safe across overlapping animated transitions).
    /// Uses `client` when passed explicitly, or falls back to the active `TraceraClient`.
    func traceraScreen(
        _ route: String,
        name: String? = nil,
        client: TraceraClient? = nil
    ) -> some View {
        modifier(TraceraScreenViewModifier(route: route, name: name, client: client))
    }
}
#endif
