import CoreLocation
import CoreMotion
import SwiftUI

/// START or STOP, what the tracker is doing and why, battery, uploads, cell toggle, MAPS.
struct MainView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var uploader: Uploader
    @ObservedObject var notifier: Notifier
    @ObservedObject var media: MediaService
    @State private var showSettings = false
    @State private var confirmStop = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    statusCard
                    mainButton
                    if let msg = tracker.startMessage {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(msg).foregroundStyle(.secondary)
                        }
                    }
                    if let r = tracker.refusal {
                        notice(r, icon: "info.circle")
                            .onTapGesture { tracker.clearRefusal() }
                    }
                    ForEach(warnings, id: \.text) { w in
                        warningRow(w)
                    }
                    infoCard
                    mapsButton
                }
                .padding()
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle(title)
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showSettings = true
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .accessibilityLabel("Settings and help")
                }
            }
            .sheet(isPresented: $showSettings) {
                SettingsView(model: model, tracker: tracker, uploader: uploader)
            }
            .confirmationDialog("Stop tracking?", isPresented: $confirmStop, titleVisibility: .visible) {
                Button("Stop", role: .destructive) { tracker.stopTapped() }
            } message: {
                Text("Tracking stays off until you tap START again.")
            }
        }
    }

    private var title: String {
        // While tracking, the resort this session is at; before START there is nothing to pick.
        tracker.isTracking ? (tracker.snapshot.sessionResort?.resort.name ?? "Corduroy") : "Corduroy"
    }

    // MARK: - Status

    private var statusCard: some View {
        let s = tracker.snapshot
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Image(systemName: icon(s.state))
                    .font(.title2)
                    .foregroundStyle(tint(s.state))
                Text(Texts.stateTitle(s.state))
                    .font(.largeTitle.bold())
                Spacer()
                if let id = model.identity {
                    HStack(spacing: 6) {
                        RiderDot(hex: id.riderColor)
                        Text(id.riderName).font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
            Text(Texts.reason(s, resort: s.sessionResort?.resort, clock: tracker.clock))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if s.lowPower && tracker.isTracking {
                Label("Saving battery: one point every \((model.config?.tunables.batteryLowFixIntervalMs ?? 30000) / 1000) s",
                      systemImage: "battery.25")
                    .font(.footnote)
                    .foregroundStyle(.orange)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding()
        .background(RoundedRectangle(cornerRadius: 16).fill(Color(.secondarySystemGroupedBackground)))
    }

    private var mainButton: some View {
        Button {
            if tracker.isTracking { confirmStop = true } else { tracker.startTapped() }
        } label: {
            Text(tracker.isTracking ? "STOP" : "START")
                .font(.title.bold())
                .frame(maxWidth: .infinity, minHeight: 64)
        }
        .buttonStyle(.borderedProminent)
        .tint(tracker.isTracking ? .red : .green)
        .disabled(tracker.starting)
        .accessibilityHint(tracker.isTracking ? "Stops tracking for the day" : "Starts tracking your runs")
    }

    // MARK: - Info

    private var infoCard: some View {
        TimelineView(.periodic(from: .now, by: 15)) { context in
            VStack(alignment: .leading, spacing: 12) {
                infoRow("battery.75", "Battery", batteryText)
                infoRow("icloud.and.arrow.up", "Last upload", uploadText(now: context.date))
                if tracker.isTracking {
                    infoRow("dot.radiowaves.left.and.right", "Live location", liveText(now: context.date))
                }
                photosRow
                Toggle(isOn: $model.cellUpload) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Upload over cell data")
                        Text("Off: your full track and full-size photos upload on Wi-Fi. Your live spot and photo previews always show.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                if let d = AppServices.shared.installExpires, !InstallInfo.needsWarning(expires: d, now: context.date) {
                    Text(InstallInfo.untilText(d))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
            .background(RoundedRectangle(cornerRadius: 16).fill(Color(.secondarySystemGroupedBackground)))
        }
    }

    @ViewBuilder
    private var photosRow: some View {
        let settings = { tracker.openSettings() }
        switch media.access {
        case .notDetermined:
            infoRow("photo.on.rectangle", "Photos", "Photos and videos you take while tracking can show up on the map.",
                    action: ("Turn on", { Task { await media.requestAccess() } }))
        case .denied, .restricted:
            infoRow("photo.on.rectangle", "Photos", "Off. Allow Photos for Corduroy in Settings to put yours on the map.",
                    action: ("Settings", settings))
        case .limited:
            infoRow("photo.on.rectangle", "Photos", "Corduroy only sees the photos you picked. Choose Full Access in Settings so new ones show up.",
                    action: ("Settings", settings))
        default:
            infoRow("photo.on.rectangle", "Photos", photosText)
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
        return tracker.isTracking ? "Photos and videos you take now show up on the map."
                                  : "Photos and videos you take while tracking show up on the map."
    }

    private var batteryText: String {
        guard let b = tracker.battery, let lvl = b.level else { return "Unknown" }
        return b.charging ? "\(lvl)%, charging" : "\(lvl)%"
    }

    private func uploadText(now: Date) -> String {
        let waiting = uploader.pendingPoints
        var s = Texts.ago(uploader.lastUploadAt, now: now)
        s = s.prefix(1).uppercased() + s.dropFirst()
        if waiting > 0 {
            let canSend = AppServices.shared.network.allowsBulk(cell: model.cellUpload)
            let noun = waiting == 1 ? "point" : "points"
            s += ". \(waiting.formatted()) \(noun) waiting\(canSend ? "" : " for Wi-Fi")."
        } else if uploader.lastUploadAt == nil {
            s = "Nothing to upload yet."
        } else {
            s += ". All uploaded."
        }
        return s
    }

    private func liveText(now: Date) -> String {
        if uploader.lastPingFailed { return "No signal right now. Your track is saved on the phone." }
        guard let t = uploader.lastPingAt else { return "Sending…" }
        let ago = Texts.ago(t, now: now)
        return "Sent \(ago)"
    }

    private func infoRow(_ icon: String, _ title: String, _ value: String,
                         action: (String, () -> Void)? = nil) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon).frame(width: 24).foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold))
                Text(value).font(.subheadline).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let action {
                Spacer(minLength: 4)
                Button(action.0, action: action.1).font(.subheadline.weight(.semibold))
            }
        }
    }

    private var mapsButton: some View {
        Button {
            if let url = model.serverURL { UIApplication.shared.open(url) }
        } label: {
            Label("MAPS", systemImage: "map")
                .font(.headline)
                .frame(maxWidth: .infinity, minHeight: 48)
        }
        .buttonStyle(.bordered)
        .accessibilityHint("Opens the group map")
    }

    // MARK: - Warnings

    struct Warning {
        var text: String
        var fix: String?
        var action: (() -> Void)?
    }

    private var warnings: [Warning] {
        var w: [Warning] = []
        let settings = { tracker.openSettings() }
        if model.needsRejoin {
            w.append(Warning(text: "This phone needs to join the group again. Your track is saved.",
                             fix: "Join", action: { model.forgetThisPhone() }))
        }
        switch tracker.authStatus {
        case .denied, .restricted:
            w.append(Warning(text: "Location is off for Corduroy, so it can't track.", fix: "Settings", action: settings))
        case .authorizedWhenInUse:
            w.append(Warning(text: "Location is set to While Using. Set it to Always so tracking can restart by itself.",
                             fix: "Settings", action: settings))
        default:
            break
        }
        if !tracker.preciseLocation && tracker.authStatus != .denied {
            w.append(Warning(text: "Precise Location is off, so your runs won't show up.", fix: "Settings", action: settings))
        }
        if tracker.motionStatus == .denied || tracker.motionStatus == .restricted {
            w.append(Warning(text: "Motion is off, so tracking takes longer to notice you moving again.",
                             fix: "Settings", action: settings))
        }
        if notifier.status == .denied {
            w.append(Warning(text: "Notifications are off, so you won't hear when tracking ends.", fix: "Settings", action: settings))
        }
        if tracker.backgroundRefresh != .available && !tracker.lowPowerMode {
            w.append(Warning(text: "Background App Refresh is off. Turn it on so Corduroy can restart by itself if your phone closes it.",
                             fix: "Settings", action: settings))
        }
        if tracker.lowPowerMode {
            w.append(Warning(text: "Low Power Mode is on. Tracking works, but if your phone closes Corduroy it can't restart by itself.",
                             fix: nil, action: nil))
        }
        if let off = model.clockOffsetS, abs(off) > 120 {
            w.append(Warning(text: "Your phone's clock is off by \(Int(abs(off) / 60)) min. Set it to automatic in Settings.",
                             fix: "Settings", action: settings))
        }
        if let d = AppServices.shared.installExpires, InstallInfo.needsWarning(expires: d, now: Date()) {
            w.append(Warning(text: InstallInfo.warningText(d, now: Date()), fix: nil, action: nil))
        }
        if let p = model.configProblem {
            w.append(Warning(text: p, fix: nil, action: nil))
        }
        if AppServices.shared.store == nil {
            w.append(Warning(text: "Corduroy can't save your track on this phone. Restart the phone, then open Corduroy.",
                             fix: nil, action: nil))
        }
        return w
    }

    private func warningRow(_ w: Warning) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            Text(w.text).font(.subheadline).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if let fix = w.fix, let action = w.action {
                Button(fix, action: action).font(.subheadline.weight(.semibold))
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.orange.opacity(0.12)))
    }

    private func notice(_ text: String, icon: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon).foregroundStyle(.blue)
            Text(text).font(.subheadline).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.blue.opacity(0.10)))
    }

    private func icon(_ s: TrackerState) -> String {
        switch s {
        case .off: return "moon.zzz"
        case .riding: return "figure.skiing.downhill"
        case .paused: return "pause.circle.fill"
        case .stopped: return "stop.circle.fill"
        }
    }

    private func tint(_ s: TrackerState) -> Color {
        switch s {
        case .off: return .secondary
        case .riding: return .green
        case .paused: return .orange
        case .stopped: return .red
        }
    }
}
