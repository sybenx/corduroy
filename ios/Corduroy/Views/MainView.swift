import CoreLocation
import CoreMotion
import SwiftUI

/// Two huge buttons, START (STOP while tracking) and MAPS, with a small status above and a small
/// Runs and lifts button below when the resort has a status page. You and the gear hold
/// everything else.
struct MainView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var uploader: Uploader
    @ObservedObject var notifier: Notifier
    @ObservedObject var media: MediaService
    @ObservedObject var account: AccountService
    @State private var showSettings = false
    @State private var showYou = false
    @State private var confirmStop = false
    @State private var openStatus: StatusPage.Target?

    var body: some View {
        GeometryReader { geo in
            VStack(spacing: 12) {
                topBar
                status
                notices
                startButton
                    .frame(maxWidth: .infinity, minHeight: 150, maxHeight: .infinity)
                    .layoutPriority(1)
                mapsButton
                    .frame(maxWidth: .infinity)
                    .frame(height: max(110, geo.size.height * 0.27))
                if let page = statusPage {
                    statusButton(page)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 6)
            .padding(.bottom, 12)
        }
        .background(Color(.systemBackground).ignoresSafeArea())
        .sheet(isPresented: $showSettings) {
            SettingsView(model: model, tracker: tracker, uploader: uploader, media: media)
        }
        .sheet(isPresented: $showYou) {
            YouView(model: model, account: account)
        }
        .sheet(item: $openStatus) { page in
            RunsAndLiftsView(target: page) { status in
                await model.shareResortStatus(resortId: page.resort.id, status)
            }
        }
        .confirmationDialog("Stop tracking?", isPresented: $confirmStop, titleVisibility: .visible) {
            Button("Stop", role: .destructive) { tracker.stopTapped() }
                .accessibilityIdentifier("confirm-stop")
        } message: {
            Text("Tracking stays off until you tap START again.")
        }
        .onAppear {
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "CorduroyTestShowYou") { showYou = true }
            #endif
        }
        .task {
            #if DEBUG
            // `-CorduroyTestShowStatus YES`: open Runs and lifts as soon as there is a page (screenshots).
            guard UserDefaults.standard.bool(forKey: "CorduroyTestShowStatus") else { return }
            for _ in 0..<60 {
                if let page = statusPage { openStatus = page; return }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            #endif
        }
    }

    /// The resort whose run and lift page the small button opens, if it has one (0.7.0).
    private var statusPage: StatusPage.Target? {
        StatusPage.pick(resorts: model.config?.resorts ?? [], session: tracker.snapshot.sessionResort,
                        tracking: tracker.isTracking, near: tracker.lastKnownFix)
    }

    // MARK: - Top

    private var topBar: some View {
        HStack(spacing: 10) {
            Button {
                showYou = true
            } label: {
                HStack(spacing: 8) {
                    AvatarView(url: account.avatarURL, color: account.color, name: account.name, size: 34)
                    Text(account.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("you")
            .accessibilityLabel("You: \(account.name)")
            Spacer()
            Button {
                showSettings = true
            } label: {
                Image(systemName: "gearshape")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                    .frame(width: 40, height: 40)
            }
            .accessibilityIdentifier("settings")
            .accessibilityLabel("Settings and help")
        }
    }

    // MARK: - Status

    private var status: some View {
        let s = tracker.snapshot
        return TimelineView(.periodic(from: .now, by: 15)) { context in
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Image(systemName: icon(s.state)).foregroundStyle(tint(s.state))
                    Text(s.state.rawValue.capitalized).font(.headline)
                }
                Text(tracker.isTracking ? Texts.recordingTitle(s, clock: tracker.clock) : "")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Text(detailLine(now: context.date))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if s.lowPower && tracker.isTracking {
                    Text("Saving battery: one point every \((model.config?.tunables.batteryLowFixIntervalMs ?? 30000) / 1000) s")
                        .font(.footnote)
                        .foregroundStyle(.orange)
                }
                if let d = AppServices.shared.installExpires, !InstallInfo.needsWarning(expires: d, now: context.date) {
                    Text(InstallInfo.untilText(d))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// "Battery 76% · Uploaded 2 min ago · Live just now", short.
    private func detailLine(now: Date) -> String {
        var parts: [String] = []
        if let b = tracker.battery, let lvl = b.level {
            parts.append(b.charging ? "Battery \(lvl)%, charging" : "Battery \(lvl)%")
        }
        parts.append(uploadText(now: now))
        if tracker.isTracking {
            if uploader.lastPingFailed {
                parts.append("No signal, saved on the phone")
            } else if let t = uploader.lastPingAt {
                parts.append("Live \(Texts.ago(t, now: now))")
            }
        }
        return parts.joined(separator: " · ")
    }

    private func uploadText(now: Date) -> String {
        let waiting = uploader.pendingPoints
        if uploader.lastUploadAt == nil && waiting == 0 { return "Nothing to upload yet" }
        var s = "Uploaded \(Texts.ago(uploader.lastUploadAt, now: now))"
        if waiting > 0 {
            let online = AppServices.shared.network.isOnline
            s += ", \(waiting.formatted()) waiting\(online ? "" : " for signal")"
        }
        return s
    }

    // MARK: - Notices

    @ViewBuilder
    private var notices: some View {
        if let msg = tracker.startMessage {
            HStack(spacing: 10) {
                ProgressView()
                Text(msg).font(.subheadline).foregroundStyle(.secondary)
                Spacer(minLength: 0)
            }
        }
        if case .refused(let r)? = tracker.problem {
            notice(Texts.refusal(r), icon: "info.circle")
                .onTapGesture { tracker.clearProblem() }
        }
        ForEach(Array(warnings.prefix(3)), id: \.text) { w in
            warningRow(w)
        }
    }

    // MARK: - The two buttons

    private var startButton: some View {
        let s = tracker.snapshot
        let resort = s.sessionResort?.resort.name
        return Button {
            if tracker.isActive { confirmStop = true } else { tracker.startTapped() }
        } label: {
            ZStack {
                RoundedRectangle(cornerRadius: 30, style: .continuous).fill(Palette.startFill)
                VStack(spacing: 14) {
                    if tracker.isTracking {
                        HStack(spacing: 10) {
                            LiveDot(color: s.state == .riding ? .green : .orange, pulsing: s.state == .riding)
                            Text(s.state == .riding ? "Recording\(resort.map { " at \($0)" } ?? "")"
                                                    : "Paused\(resort.map { " at \($0)" } ?? "")")
                                .font(.headline)
                                .foregroundStyle(.white.opacity(0.85))
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                        }
                    }
                    if tracker.starting {
                        ProgressView().tint(.white).scaleEffect(1.6)
                    } else {
                        Text(tracker.isActive ? "STOP" : "START")
                            .font(.system(size: 76, weight: .heavy, design: .rounded))
                            .minimumScaleFactor(0.5)
                            .foregroundStyle(.white)
                    }
                }
                .padding(20)
            }
            .contentShape(RoundedRectangle(cornerRadius: 30, style: .continuous))
        }
        .buttonStyle(PressStyle())
        .disabled(tracker.starting)
        .accessibilityIdentifier("start-stop")
        .accessibilityLabel(tracker.isActive ? "Stop" : "Start")
        .accessibilityHint(tracker.isActive ? "Asks before it stops tracking for the day" : "Starts tracking your runs")
    }

    private var mapsButton: some View {
        Button {
            if let url = model.serverURL { UIApplication.shared.open(url) }
        } label: {
            ZStack {
                RoundedRectangle(cornerRadius: 30, style: .continuous).fill(Palette.mapsFill)
                HStack(spacing: 14) {
                    Image(systemName: "map.fill").font(.system(size: 40, weight: .bold))
                    Text("MAPS").font(.system(size: 60, weight: .heavy, design: .rounded)).minimumScaleFactor(0.5)
                }
                .foregroundStyle(Palette.mapsText)
                .padding(16)
            }
            .contentShape(RoundedRectangle(cornerRadius: 30, style: .continuous))
        }
        .buttonStyle(PressStyle())
        .accessibilityIdentifier("maps")
        .accessibilityLabel("Maps")
        .accessibilityHint("Opens the group map")
    }

    private func statusButton(_ page: StatusPage.Target) -> some View {
        Button {
            openStatus = page
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "cablecar")
                Text("Runs and lifts")
            }
            .font(.headline)
            .foregroundStyle(.primary)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color(.secondarySystemBackground)))
            .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(PressStyle())
        .accessibilityIdentifier("runs-and-lifts")
        .accessibilityLabel("Runs and lifts")
        .accessibilityHint("Shows which runs and lifts are open at \(page.resort.name)")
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
            w.append(Warning(text: "Location is off for Hesh, so it can't track.", fix: "Settings", action: settings))
        case .authorizedWhenInUse:
            w.append(Warning(text: "Location is set to While Using. Set it to Always so tracking can restart by itself.",
                             fix: "Settings", action: settings))
        default:
            break
        }
        if !tracker.preciseLocation && tracker.authStatus != .denied {
            w.append(Warning(text: "Precise Location is off, so your runs won't show up.", fix: "Settings", action: settings))
        }
        if let d = AppServices.shared.installExpires, InstallInfo.needsWarning(expires: d, now: Date()) {
            w.append(Warning(text: InstallInfo.warningText(d, now: Date()), fix: nil, action: nil))
        }
        if AppServices.shared.store == nil {
            w.append(Warning(text: "Hesh can't save your track on this phone. Restart the phone, then open Hesh.",
                             fix: nil, action: nil))
        }
        if notifier.status == .denied {
            w.append(Warning(text: "Notifications are off, so you won't hear when tracking ends.", fix: "Settings", action: settings))
        }
        if tracker.backgroundRefresh != .available && !tracker.lowPowerMode {
            w.append(Warning(text: "Background App Refresh is off. Turn it on so Hesh can restart by itself if your phone closes it.",
                             fix: "Settings", action: settings))
        }
        if tracker.motionStatus == .denied || tracker.motionStatus == .restricted {
            w.append(Warning(text: "Motion is off, so tracking takes longer to notice you moving again.",
                             fix: "Settings", action: settings))
        }
        if tracker.lowPowerMode {
            w.append(Warning(text: "Low Power Mode is on. Tracking works, but if your phone closes Hesh it can't restart by itself.",
                             fix: nil, action: nil))
        }
        if let off = model.clockOffsetS, abs(off) > 120 {
            w.append(Warning(text: "Your phone's clock is off by \(Int(abs(off) / 60)) min. Set it to automatic in Settings.",
                             fix: "Settings", action: settings))
        }
        if let p = model.configProblem {
            w.append(Warning(text: p, fix: nil, action: nil))
        }
        return w
    }

    private func warningRow(_ w: Warning) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.footnote)
            Text(w.text).font(.footnote).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if let fix = w.fix, let action = w.action {
                Button(fix, action: action).font(.footnote.weight(.semibold))
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color(.secondarySystemBackground)))
    }

    private func notice(_ text: String, icon: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon).foregroundStyle(.secondary)
            Text(text).font(.subheadline).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color(.secondarySystemBackground)))
    }

    private func icon(_ s: TrackerState) -> String {
        switch s {
        case .off: return "moon.zzz"
        case .riding: return "figure.skiing.downhill"
        case .paused: return "pause.circle.fill"
        case .stopped: return "stop.circle.fill"
        case .waiting: return "hourglass"
        }
    }

    private func tint(_ s: TrackerState) -> Color {
        switch s {
        case .off: return .secondary
        case .riding: return .green
        case .paused: return .orange
        case .stopped: return .secondary
        case .waiting: return .blue
        }
    }
}

/// Neutral colors: a near-black START and a light grey MAPS, in light and dark mode alike.
enum Palette {
    static let startFill = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 0.17, alpha: 1) : UIColor(white: 0.09, alpha: 1) })
    static let mapsFill = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 0.86, alpha: 1) : UIColor(white: 0.9, alpha: 1) })
    static let mapsText = Color(white: 0.08)
}

/// Shrinks a little while pressed, so a big button still feels like a button.
struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .opacity(configuration.isPressed ? 0.9 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// The "it's live" dot on STOP: pulses while riding.
struct LiveDot: View {
    let color: Color
    let pulsing: Bool
    @State private var ring = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 14, height: 14)
            .overlay(
                Circle()
                    .stroke(color.opacity(0.6), lineWidth: 3)
                    .scaleEffect(ring ? 2.4 : 1)
                    .opacity(pulsing ? (ring ? 0 : 1) : 0)
            )
            .onAppear {
                guard pulsing else { return }
                withAnimation(.easeOut(duration: 1.4).repeatForever(autoreverses: false)) { ring = true }
            }
            .accessibilityHidden(true)
    }
}
