import Foundation
import Network

/// Online or not, and whether the link is Wi-Fi-like or cellular-like ("expensive": cell or hotspot).
@MainActor
final class NetworkMonitor: ObservableObject {
    @Published private(set) var isOnline = true
    @Published private(set) var isExpensive = false
    @Published private(set) var isConstrained = false
    var onChange: (() -> Void)?

    private let monitor = NWPathMonitor()
    private var started = false

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            let expensive = path.isExpensive
            let constrained = path.isConstrained
            DispatchQueue.main.async {
                self?.update(online: online, expensive: expensive, constrained: constrained)
            }
        }
        monitor.start(queue: DispatchQueue(label: "cc.aaro.corduroy.net"))
    }

    private func update(online: Bool, expensive: Bool, constrained: Bool) {
        let changed = online != isOnline || expensive != isExpensive || constrained != isConstrained || !started
        isOnline = online
        isExpensive = expensive
        isConstrained = constrained
        started = true
        if changed { onChange?() }
    }

    /// Full-size photos and videos (0.5.2): Wi-Fi always, cell data only when the rider allows it.
    /// Everything else goes over any network.
    func allowsBulk(cell: Bool) -> Bool { isOnline && (!isExpensive || cell) }

    var summary: String {
        guard isOnline else { return "offline" }
        return isExpensive ? "online (cell)" : "online (Wi-Fi)"
    }
}
