import CoreLocation
import CoreMotion
import SwiftUI

/// The iPhone's one screen: the welcome art where the map would be, a glass top bar (you, and
/// whether your day is getting through), cards for anything that needs you, and at the bottom
/// "Open the map" and the Start skiing card, which turns into Waiting, Recording or Stopped.
struct MainView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var uploader: Uploader
    @ObservedObject var notifier: Notifier
    @ObservedObject var media: MediaService
    @ObservedObject var account: AccountService
    @State private var showYou = false
    @State private var confirmStop = false
    @State private var openStatus: StatusPage.Target?
    /// The low battery stop the rider said OK to (its time), so its card stays away.
    @AppStorage("seenBatteryStopAt") private var seenBatteryStopAt: Double = 0
    /// "Got it" on the battery saver card, until the saver ends.
    @AppStorage("seenBatterySaver") private var seenBatterySaver = false

    private var s: MachineState { tracker.snapshot }
    private var recording: Bool { s.state == .riding || s.state == .paused }
    private var active: Bool { recording || s.state == .waiting }

    var body: some View {
        ZStack(alignment: .top) {
            Hesh.page.ignoresSafeArea()
            Image("WelcomeArt")
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity)
                .ignoresSafeArea(edges: .top)
                .accessibilityHidden(true)
            ScrollView {
                VStack(spacing: 10) {
                    topBar
                    alerts
                }
                .padding(.horizontal, 12)
                .padding(.top, 4)
                .padding(.bottom, 12)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 10) {
                    mapCard
                    stateCard
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 8)
            }
            if confirmStop {
                stopConfirm
                    .transition(.opacity)
                    .zIndex(1)
            }
        }
        .environment(\.colorScheme, .light)
        .preferredColorScheme(.dark)  // white clock and battery over the navy sky of the art
        .animation(.easeOut(duration: 0.2), value: confirmStop)
        .fullScreenCover(isPresented: $showYou) {
            YouView(model: model, account: account, tracker: tracker, uploader: uploader, media: media,
                    notifier: notifier) {
                showYou = false
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { confirmStop = true }
            }
        }
        .sheet(item: $openStatus) { page in
            RunsAndLiftsView(target: page) { status in
                await model.shareResortStatus(resortId: page.resort.id, status)
            }
            .tint(Hesh.link)
            .environment(\.colorScheme, .light)
            .preferredColorScheme(.light)
        }
        // "Track your run?" (0.9.0): at a ski area with no resort yet.
        .alert("Track your run?", isPresented: Binding(get: { model.trackHere != nil }, set: { if !$0 && model.trackHere != nil { model.declineTrackHere() } }),
               presenting: model.trackHere) { _ in
            Button("Track") {
                Task { if await model.acceptTrackHere() { tracker.startTapped() } }
            }
            Button("Not now", role: .cancel) { model.declineTrackHere() }
        } message: { area in
            Text(area.name)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            lookForSkiArea()
        }
        .onChange(of: s.lowPower) { on in
            if !on { seenBatterySaver = false }
        }
        .onChange(of: recording) { on in
            if !on { confirmStop = false }
        }
        .onAppear {
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "CorduroyTestShowYou") { showYou = true }
            if UserDefaults.standard.bool(forKey: "CorduroyTestShowStopConfirm") { confirmStop = true }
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

    /// The resort whose run and lift page "Runs and lifts" opens, if it has one (0.7.0).
    private var statusPage: StatusPage.Target? {
        StatusPage.pick(resorts: model.config?.resorts ?? [], session: s.sessionResort,
                        tracking: recording, near: tracker.lastKnownFix)
    }

    /// Outside every resort and not tracking: ask the server whether this is a ski area with no resort yet.
    private func lookForSkiArea() {
        guard !active, !tracker.isActive, let fix = tracker.lastKnownFix,
              Date().timeIntervalSince1970 * 1000 - Double(fix.t) < 30 * 60 * 1000 else { return }
        let resorts = model.config?.resorts ?? []
        if resorts.contains(where: { (Boundary(geoJSON: $0.boundary, bufferM: $0.resort.bufferM)?.contains(fix)) ?? false }) { return }
        Task { await model.checkTrackHere(at: fix) }
    }

    private func openMap() {
        if let url = model.mapURL { UIApplication.shared.open(url) }
    }

    // MARK: - Top bar

    private var topBar: some View {
        HStack(spacing: 8) {
            TimelineView(.periodic(from: .now, by: 15)) { context in
                VStack(alignment: .leading, spacing: 1) {
                    Text(model.identity?.groupName ?? "Hesh")
                        .hesh(16, .semibold)
                        .foregroundStyle(Hesh.text)
                        .lineLimit(1)
                    Text(statusLine(now: context.date))
                        .hesh(12.5)
                        .foregroundStyle(Hesh.muted)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
            }
            if let page = statusPage {
                // Update lifts: the resort's page, read and shared with everyone (0.7.0).
                Button {
                    openStatus = page
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "cablecar")
                            .font(.system(size: 13, weight: .semibold))
                        Text("Update lifts").hesh(13, .semibold)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 11)
                    .frame(height: 32)
                    .background(Capsule().fill(Hesh.green))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("runs-and-lifts")
                .accessibilityLabel("Update lifts at \(page.resort.name)")
            }
            Button {
                showYou = true
            } label: {
                AvatarView(url: account.avatarURL, color: account.color, name: account.name, size: 30)
                    .padding(2)
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("you")
            .accessibilityLabel("You: \(account.name)")
        }
        .padding(.vertical, 4)
        .padding(.leading, 6)
        .padding(.trailing, 4)
        .frame(minHeight: 52)
        .glass()
    }

    /// Whether today is getting through: "Live just now", "Uploaded 2 min ago", "No signal, saved
    /// on the phone".
    private func statusLine(now: Date) -> String {
        if active {
            if uploader.lastPingFailed { return recording ? "No signal, saved on the phone" : "No signal right now" }
            if let t = uploader.lastPingAt { return "Live \(Texts.ago(t, now: now))" }
            return recording ? "Recording" : "Waiting for the mountain"
        }
        if uploader.pendingPoints > 0 {
            return AppServices.shared.network.isOnline ? "Uploading your day" : "Saved on the phone, uploads with signal"
        }
        guard let t = uploader.lastUploadAt else { return "Nothing to upload yet" }
        let ago = Texts.ago(t, now: now)
        return ago.hasSuffix("ago") || ago == "just now" ? "Uploaded \(ago)" : "Uploaded at \(ago)"
    }

    // MARK: - Cards that need you

    @ViewBuilder
    private var alerts: some View {
        if let card = locationLost {
            NoticeCard(icon: CardIcon(systemName: "location.slash", tint: Hesh.red, fill: Hesh.redTint), card: card) {
                Button("Turn on location") { tracker.openSettings() }
                    .buttonStyle(HeshButtonStyle(kind: .primary))
                Button("Done for today") { tracker.stopTapped() }
                    .buttonStyle(HeshButtonStyle(kind: .secondary))
            }
        }
        if let p = tracker.problem, !active {
            problemCard(p)
        }
        if let note = batteryStopNote {
            NoticeCard(icon: batteryIcon(Hesh.red, Hesh.redTint, level: 0.05),
                       card: Texts.batteryStopped(level: note.battery, waited: s.sessionStart == nil)) {
                Button("Start anyway") { tracker.startAnywayTapped() }
                    .buttonStyle(HeshButtonStyle(kind: .secondary))
                    .accessibilityIdentifier("start-anyway")
                Button("OK") { seenBatteryStopAt = Double(note.t) }
                    .buttonStyle(HeshButtonStyle(kind: .primary))
            }
        }
        if recording && s.lowPower && !seenBatterySaver {
            NoticeCard(icon: batteryIcon(Hesh.warn, Hesh.warnTint, level: 0.15),
                       card: Texts.batterySaver(level: tracker.battery?.level, tunables: model.config?.tunables)) {
                Button("Got it") { seenBatterySaver = true }
                    .buttonStyle(HeshButtonStyle(kind: .primary))
            }
        }
        let w = warnings
        if !w.isEmpty {
            VStack(spacing: 0) {
                ForEach(Array(w.prefix(3).enumerated()), id: \.element.text) { i, warning in
                    if i > 0 { Rectangle().fill(Hesh.line).frame(height: 1).padding(.leading, 46) }
                    warningRow(warning)
                }
            }
            .glass()
        }
    }

    /// Location went away while on (contract faults): the dot stopped, and how to get it back.
    private var locationLost: Texts.Card? {
        guard active, let f = s.fault else { return nil }
        return Texts.locationLost(f, lastFix: s.lastFixT, clock: tracker.clock)
    }

    /// A low battery stop from today the rider has not said OK to.
    private var batteryStopNote: TransitionNote? {
        guard s.state == .stopped, s.stopReason == .lowBattery, let note = s.note,
              Double(note.t) != seenBatteryStopAt, isToday(note.t) else { return nil }
        return note
    }

    @ViewBuilder
    private func problemCard(_ p: TrackerController.StartProblem) -> some View {
        switch p {
        case .refused(.batteryLow(let pct)):
            NoticeCard(icon: batteryIcon(Hesh.red, Hesh.redTint, level: 0.05),
                       card: Texts.batteryRefused(level: pct, stopPct: model.config?.tunables.batteryStopPct)) {
                Button("Start anyway") { tracker.startAnywayTapped() }
                    .buttonStyle(HeshButtonStyle(kind: .secondary))
                    .accessibilityIdentifier("start-anyway")
                Button("OK") { tracker.clearProblem() }
                    .buttonStyle(HeshButtonStyle(kind: .primary))
            }
        case .refused(.dayOver):
            EmptyView()  // the bottom card says it
        case .refused(let r):
            NoticeCard(icon: CardIcon(systemName: "exclamationmark", tint: Hesh.warn, fill: Hesh.warnTint),
                       card: Texts.refusalCard(r)) {
                Button("OK") { tracker.clearProblem() }
                    .buttonStyle(HeshButtonStyle(kind: .primary))
            }
        case .locationOff, .approximate:
            NoticeCard(icon: CardIcon(systemName: "location.slash", tint: Hesh.red, fill: Hesh.redTint),
                       card: p == .approximate ? Texts.startNeedsPrecise
                                               : Texts.startNeedsLocation(phoneWide: !tracker.locationServicesEnabled)) {
                Button("Turn on location") { tracker.openSettings() }
                    .buttonStyle(HeshButtonStyle(kind: .primary))
                Button("OK") { tracker.clearProblem() }
                    .buttonStyle(HeshButtonStyle(kind: .secondary))
            }
        }
    }

    private func batteryIcon(_ tint: Color, _ fill: Color, level: CGFloat) -> BatteryIcon {
        BatteryIcon(tint: tint, fill: fill, level: level)
    }

    // MARK: - Bottom: the map and the state card

    private var mapCard: some View {
        VStack(spacing: 0) {
            linkRow(icon: "map", title: "Open the map", subtitle: "See where everyone is right now", id: "maps",
                    action: openMap)
        }
        .padding(.vertical, 4)
        .glass()
    }

    private func linkRow(icon: String, title: String, subtitle: String, id: String,
                         action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(Hesh.text)
                    .frame(width: 36, height: 36)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Hesh.press))
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).hesh(15, .semibold).foregroundStyle(Hesh.text)
                    Text(subtitle).hesh(13).foregroundStyle(Hesh.muted).lineLimit(1)
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Hesh.muted)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityIdentifier(id)
        .accessibilityLabel(title)
        .accessibilityHint(subtitle)
    }

    @ViewBuilder
    private var stateCard: some View {
        if recording {
            recordingCard
        } else if s.state == .waiting {
            waitingCard
        } else if case .refused(.dayOver(let end))? = tracker.problem {
            stoppedCard(Texts.dayOverRefused(at: end)) {
                Button("OK") { tracker.clearProblem() }
                    .buttonStyle(HeshButtonStyle(kind: .secondary))
            }
        } else if let card = Texts.autoStopped(s, clock: tracker.clock), let t = s.note?.t, isToday(t) {
            stoppedCard(card) {
                Button("Start again") { tracker.startTapped() }
                    .buttonStyle(HeshButtonStyle(kind: .secondary))
                    .disabled(tracker.starting)
                    .accessibilityIdentifier("start-stop")
            }
        } else {
            startCard
        }
    }

    private var startCard: some View {
        VStack(spacing: 10) {
            Button {
                tracker.startTapped()
            } label: {
                HStack(spacing: 10) {
                    if tracker.starting {
                        ProgressView().tint(.white)
                        Text(tracker.startMessage ?? "Getting ready…")
                    } else {
                        Circle()
                            .fill(Hesh.brandTrack)
                            .frame(width: 12, height: 12)
                            .background(Circle().fill(Hesh.brandTrack.opacity(0.25)).frame(width: 20, height: 20))
                        Text("Start skiing")
                    }
                }
                .hesh(18, .bold)
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity, minHeight: 56)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Hesh.text))
                .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            .buttonStyle(ScaleStyle())
            .disabled(tracker.starting)
            .accessibilityIdentifier("start-stop")
            .accessibilityLabel(tracker.starting ? (tracker.startMessage ?? "Getting ready") : "Start skiing")
            Text(Texts.startHelper(resorts: model.config?.resorts ?? []))
                .hesh(13)
                .foregroundStyle(Hesh.muted)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 14)
        .padding(.top, 14)
        .padding(.bottom, 12)
        .glass()
    }

    private var waitingCard: some View {
        HStack(spacing: 14) {
            LiveDot(color: account.color, ring: Hesh.brandTrack)
            VStack(alignment: .leading, spacing: 2) {
                Text(Texts.waiting.title).hesh(16, .bold).foregroundStyle(Hesh.text)
                Text(Texts.waiting.body).hesh(13.5).foregroundStyle(Hesh.bodyInk)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 0)
            Button("Cancel") { tracker.stopTapped() }
                .buttonStyle(PillButtonStyle())
                .accessibilityIdentifier("start-stop")
        }
        .padding(14)
        .glass()
    }

    private var recordingCard: some View {
        TimelineView(.periodic(from: .now, by: 30)) { _ in
            HStack(spacing: 14) {
                LiveDot(color: account.color, pulsing: s.state == .riding, paused: s.state == .paused)
                VStack(alignment: .leading, spacing: 2) {
                    Text(Texts.recordingTitle(s, clock: tracker.clock)).hesh(16, .bold).foregroundStyle(Hesh.text)
                    Text(s.state == .paused ? "Paused until you move. " + Texts.recordingDetail(s, clock: tracker.clock)
                                            : Texts.recordingDetail(s, clock: tracker.clock))
                        .hesh(13.5)
                        .foregroundStyle(Hesh.bodyInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
                Spacer(minLength: 0)
                Button("Stop") { confirmStop = true }
                    .buttonStyle(PillButtonStyle())
                    .accessibilityIdentifier("start-stop")
                    .accessibilityHint("Asks before it stops for the day")
            }
            .padding(14)
            .glass()
        }
    }

    /// AutoStopped (left the resort, lifts closed) and START after every resort's day is over.
    private func stoppedCard<B: View>(_ card: Texts.Card, @ViewBuilder second: () -> B) -> some View {
        let other = second()
        return NoticeCard(icon: CardIcon(systemName: "checkmark"), card: card) {
            Button("See your day", action: openMap)
                .buttonStyle(HeshButtonStyle(kind: .primary))
            other
        }
    }

    // MARK: - Stop for today?

    private var stopConfirm: some View {
        let card = Texts.stopConfirm(resort: s.sessionResort?.resort.name)
        return ZStack(alignment: .bottom) {
            Hesh.scrim
                .ignoresSafeArea()
                .onTapGesture { confirmStop = false }
                .accessibilityHidden(true)  // "Keep recording" and the escape gesture do this
            VStack(alignment: .leading, spacing: 14) {
                Text(card.title).hesh(19, .bold).foregroundStyle(Hesh.text)
                Text(card.body).hesh(15).foregroundStyle(Hesh.bodyInk).lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                VStack(spacing: 8) {
                    Button("Keep recording") { confirmStop = false }
                        .buttonStyle(HeshButtonStyle(kind: .primary, height: 54))
                    Button("Stop for today") {
                        confirmStop = false
                        tracker.stopTapped()
                    }
                    .buttonStyle(HeshButtonStyle(kind: .secondary, height: 54))
                    .accessibilityIdentifier("confirm-stop")
                }
            }
            .padding(.horizontal, 18)
            .padding(.top, 20)
            .padding(.bottom, 18)
            .background(
                // Opaque: the Recording card sits right behind the buttons.
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(Color.white)
                    .shadow(color: Hesh.shadowInk.opacity(0.12), radius: 12, y: 8)
            )
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
            .accessibilityAction(.escape) { confirmStop = false }
        }
    }

    // MARK: - Things to fix

    struct Warning {
        enum Kind { case location, other }
        var text: String
        var fix: String?
        var kind: Kind = .other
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
            w.append(Warning(text: "Location is off for Hesh, so it can't record.", fix: "Settings", kind: .location, action: settings))
        case .authorizedWhenInUse:
            w.append(Warning(text: "Location is set to While Using. Set it to Always so Hesh keeps going in your pocket.",
                             fix: "Settings", kind: .location, action: settings))
        default:
            break
        }
        if !tracker.preciseLocation && tracker.authStatus != .denied {
            w.append(Warning(text: "Precise Location is off, so your runs won't show up.", fix: "Settings", kind: .location,
                             action: settings))
        }
        if let d = AppServices.shared.installExpires, InstallInfo.needsWarning(expires: d, now: Date()) {
            w.append(Warning(text: InstallInfo.warningText(d, now: Date())))
        }
        if AppServices.shared.store == nil {
            w.append(Warning(text: "Hesh can't save your track on this phone. Restart the phone, then open Hesh."))
        }
        if notifier.status == .denied {
            w.append(Warning(text: "Notifications are off, so you won't hear when Hesh stops.", fix: "Settings", action: settings))
        }
        if tracker.backgroundRefresh != .available && !tracker.lowPowerMode {
            w.append(Warning(text: "Background App Refresh is off. Turn it on so Hesh can restart by itself if your phone closes it.",
                             fix: "Settings", action: settings))
        }
        if tracker.motionStatus == .denied || tracker.motionStatus == .restricted {
            w.append(Warning(text: "Motion is off, so Hesh takes longer to notice you moving again.",
                             fix: "Settings", action: settings))
        }
        if tracker.lowPowerMode {
            w.append(Warning(text: "Low Power Mode is on. Hesh works, but if your phone closes it, it can't restart by itself."))
        }
        if let off = model.clockOffsetS, abs(off) > 120 {
            w.append(Warning(text: "Your phone's clock is off by \(Int(abs(off) / 60)) min. Set it to automatic in Settings.",
                             fix: "Settings", action: settings))
        }
        if let p = model.configProblem {
            w.append(Warning(text: p))
        }
        // A location card above already says it.
        let locationCard = locationLost != nil || tracker.problem == .locationOff || tracker.problem == .approximate
        return locationCard ? w.filter { $0.kind != .location } : w
    }

    private func warningRow(_ w: Warning) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Hesh.warn)
                .frame(width: 26, height: 26)
                .background(Circle().fill(Hesh.warnTint))
                .accessibilityHidden(true)
            Text(w.text)
                .hesh(13.5)
                .foregroundStyle(Hesh.bodyInk)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if let fix = w.fix, let action = w.action {
                Button(fix, action: action).buttonStyle(PillButtonStyle())
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 10)
    }

    private func isToday(_ t: Int64) -> Bool {
        Calendar.current.isDateInToday(Date(timeIntervalSince1970: Double(t) / 1000))
    }
}

/// Shrinks a little while pressed, so a big button still feels like a button.
struct ScaleStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .opacity(configuration.isPressed ? 0.9 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
