import CoreLocation
import SwiftUI
import UIKit

/// Tracking details, from You: what Hesh is doing right now, how the photos are getting on, and a
/// log to send when something looks wrong.
struct SettingsView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var uploader: Uploader
    @ObservedObject var media: MediaService
    @State private var share: ShareItem?
    @State private var lines: [String] = []

    var body: some View {
        List {
            Section {
                photosRow
            } header: {
                Text("Photos and videos")
            }
            Section {
                Button {
                    share = makeLogFile().map(ShareItem.init)
                } label: {
                    Label("Send the tracking log", systemImage: "square.and.arrow.up")
                        .foregroundStyle(Hesh.link)
                }
                .accessibilityIdentifier("send-log")
            } footer: {
                Text("If tracking ever looks wrong, send this to whoever runs the server.")
            }
            Section("Right now") {
                LabeledContent("Location", value: locationText)
                LabeledContent("Points waiting", value: uploader.pendingPoints.formatted())
                if let p = uploader.lastProblem {
                    LabeledContent("Upload", value: p)
                }
                if let d = AppServices.shared.installExpires {
                    Text(InstallInfo.untilText(d)).foregroundStyle(Hesh.muted)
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
        }
        .scrollContentBackground(.hidden)
        .background(Hesh.page.ignoresSafeArea())
        .tint(Hesh.link)
        .navigationTitle("Tracking details")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .onAppear { lines = AppServices.shared.log.recentLines(150).reversed() }
        .sheet(item: $share) { item in
            ActivityView(items: [item.url])
        }
    }

    @ViewBuilder
    private var photosRow: some View {
        switch media.access {
        case .notDetermined:
            HStack {
                Text("Photos and videos you take while skiing can show up on the map.")
                    .font(.subheadline)
                Spacer(minLength: 8)
                Button("Turn on") { Task { await media.requestAccess() } }
            }
        case .denied, .restricted:
            HStack {
                Text("Off. Allow Photos for Hesh in Settings to put yours on the map.")
                    .font(.subheadline)
                Spacer(minLength: 8)
                Button("Settings") { tracker.openSettings() }
            }
        case .limited:
            HStack {
                Text("Hesh only sees the photos you picked. Choose Full Access in Settings so new ones show up.")
                    .font(.subheadline)
                Spacer(minLength: 8)
                Button("Settings") { tracker.openSettings() }
            }
        default:
            Text(model.sharePhotos ? photosText : "Sharing photos is off, so new ones stay on the phone.")
                .font(.subheadline)
        }
    }

    private var photosText: String {
        let bulk = AppServices.shared.network.allowsBulk(cell: model.cellUpload)
        if media.waitingPreviews > 0 {
            let n = media.waitingPreviews
            let what = n == 1 ? "1 photo or video" : "\(n) photos and videos"
            return AppServices.shared.network.isOnline ? "Putting \(what) on the map." : "\(what.prefix(1).uppercased() + what.dropFirst()) waiting for signal."
        }
        if media.waitingOriginals > 0 {
            let n = media.waitingOriginals
            return bulk ? "On the map. Sending the full size of \(n)." : "On the map. Full size of \(n) waiting for Wi-Fi."
        }
        if media.onMap > 0 { return "All on the map." }
        return "Photos and videos you take while skiing show up on the map."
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
        var header = "Hesh tracking log\n"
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
        header += "clock offset \(model.clockOffsetS.map { "\(Int($0)) s" } ?? "?"), "
        header += "sharing photos \(model.sharePhotos ? "on" : "off")\n"
        header += "Points waiting \(uploader.pendingPoints), events waiting \(services.store?.eventCount() ?? 0)\n"
        if let t = model.config?.tunables, let data = try? JSONEncoder().encode(t) {
            header += "Tunables \(String(decoding: data, as: UTF8.self))\n"
        }
        header += "----\n"
        let text = header + services.log.fullText()
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("hesh-log.txt")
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
