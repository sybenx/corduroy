import CoreLocation
import SwiftUI
import UIKit

/// Who you are, where the server is, and a log to send when something looks wrong.
struct SettingsView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var uploader: Uploader
    @Environment(\.dismiss) private var dismiss
    @State private var share: ShareItem?
    @State private var confirmLeave = false
    @State private var lines: [String] = []

    var body: some View {
        NavigationStack {
            List {
                if let id = model.identity {
                    Section("You") {
                        HStack(spacing: 10) {
                            RiderDot(hex: id.riderColor, size: 18)
                            Text(id.riderName)
                            Spacer()
                            Text(id.groupName).foregroundStyle(.secondary)
                        }
                        LabeledContent("Server", value: id.server)
                    }
                }
                Section {
                    Button {
                        share = makeLogFile().map(ShareItem.init)
                    } label: {
                        Label("Send the tracking log", systemImage: "square.and.arrow.up")
                    }
                } footer: {
                    Text("If tracking ever looks wrong, send this to whoever runs the server.")
                }
                Section("Right now") {
                    LabeledContent("Location", value: locationText)
                    LabeledContent("Points waiting", value: uploader.pendingPoints.formatted())
                    if let p = uploader.lastProblem {
                        LabeledContent("Upload", value: p)
                    }
                    LabeledContent("Version", value: DeviceInfo.appVersion)
                }
                Section("Recent log") {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        Text(line)
                            .font(.system(.caption2, design: .monospaced))
                            .textSelection(.enabled)
                    }
                }
                Section {
                    Button("Leave the group on this phone", role: .destructive) { confirmLeave = true }
                        .disabled(tracker.isTracking)
                } footer: {
                    if tracker.isTracking { Text("Stop tracking first.") }
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .onAppear { lines = AppServices.shared.log.recentLines(150).reversed() }
            .sheet(item: $share) { item in
                ActivityView(items: [item.url])
            }
            .confirmationDialog("Leave the group on this phone?", isPresented: $confirmLeave, titleVisibility: .visible) {
                Button("Leave", role: .destructive) {
                    model.forgetThisPhone()
                    dismiss()
                }
            } message: {
                Text("You can join again with the group code.")
            }
        }
    }

    private var locationText: String {
        let mode: String
        switch tracker.gpsMode {
        case .off: mode = "Off"
        case .keepAlive: mode = "Resting"
        case .high: mode = "On"
        }
        guard let at = tracker.lastFixAt else { return mode }
        let age = Int(Date().timeIntervalSince(at))
        return "\(mode), updated \(age < 60 ? "\(age) s" : "\(age / 60) min") ago"
    }

    /// Status header plus the full log, as a text file to share.
    private func makeLogFile() -> URL? {
        let services = AppServices.shared
        let s = tracker.snapshot
        var header = "Corduroy tracking log\n"
        header += "\(DeviceInfo.summary)\n"
        header += "Exported \(ISO8601DateFormatter().string(from: Date())) (phone zone \(TimeZone.current.identifier))\n"
        header += "Install works until \(services.installExpires.map { ISO8601DateFormatter().string(from: $0) } ?? "no end date (no provisioning profile)")\n"
        header += "State \(s.state.rawValue)\(s.stopReason.map { " (\($0.rawValue))" } ?? ""), GPS \(tracker.gpsMode.rawValue), "
        header += "low power \(s.lowPower), location \(Texts.authName(tracker.authStatus)), precise \(tracker.preciseLocation), "
        header += "motion \(Texts.motionName(tracker.motionStatus)), refresh \(Texts.refreshName(tracker.backgroundRefresh)), "
        header += "Low Power Mode \(tracker.lowPowerMode), battery \(tracker.battery?.level.map { "\($0)%" } ?? "?")\n"
        header += "Server \(model.identity?.server ?? model.serverText), resorts \(model.config?.resorts.map(\.resort.name).joined(separator: " / ") ?? "none"), "
        header += "session \(s.sessionResort?.resort.name ?? "none"), "
        header += "config fetched \(model.configFetchedAt.map { ISO8601DateFormatter().string(from: $0) } ?? "never"), "
        header += "clock offset \(model.clockOffsetS.map { "\(Int($0)) s" } ?? "?")\n"
        header += "Points waiting \(uploader.pendingPoints), events waiting \(services.store?.eventCount() ?? 0)\n"
        if let t = model.config?.tunables, let data = try? JSONEncoder().encode(t) {
            header += "Tunables \(String(decoding: data, as: UTF8.self))\n"
        }
        header += "----\n"
        let text = header + services.log.fullText()
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("corduroy-log.txt")
        do {
            try Data(text.utf8).write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }
}

struct ShareItem: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

struct ActivityView: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
