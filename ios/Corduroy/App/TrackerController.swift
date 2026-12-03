import CoreLocation
import CoreMotion
import UIKit

/// Runs the tracker on the phone: feeds TrackerMachine from CoreLocation, CoreMotion, the barometer,
/// the battery and a timer, and puts the hardware where the machine says.
///
/// Staying alive in a pocket all day:
/// - Riding: best-accuracy location, background updates on, automatic pausing off, blue indicator on.
/// - Paused: location stays on at about 100 m accuracy (Wi-Fi and cell, GPS only now and then), which
///   keeps iOS from suspending the app; the motion chip, a timer and short best-accuracy checks decide
///   when to ride. (Not 3 km accuracy: since iOS 16.4 an app at that accuracy with significant-change
///   monitoring on may be suspended.)
/// - If iOS still ends the app, significant-change monitoring and a region around the pause spot
///   relaunch it (needs Always), it restores its state and carries on. A notification scheduled ten
///   minutes ahead and pushed back every minute fires if the app ever goes quiet.
@MainActor
final class TrackerController: NSObject, ObservableObject {
    @Published private(set) var snapshot: MachineState
    @Published private(set) var starting = false
    @Published private(set) var startMessage: String?
    @Published private(set) var refusal: String?
    @Published private(set) var authStatus: CLAuthorizationStatus = .notDetermined
    @Published private(set) var preciseLocation = true
    @Published private(set) var motionStatus: CMAuthorizationStatus = CMMotionActivityManager.authorizationStatus()
    @Published private(set) var battery: BatteryReading?
    @Published private(set) var lowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
    @Published private(set) var backgroundRefresh: UIBackgroundRefreshStatus = .available
    @Published private(set) var gpsMode: GPSMode = .off
    @Published private(set) var lastFixAt: Date?
    @Published private(set) var lastFixAccuracy: Double?

    var isTracking: Bool { machine.isTracking }
    var config: TrackerConfig? { machine.config }
    var clock: ResortClock? { machine.clock }
    /// Where the phone last knew it was, however old (nil without location access). Asks for no fix.
    var lastKnownFix: Fix? { manager.location.flatMap(makeFix) }

    private var machine: TrackerMachine
    private let manager = CLLocationManager()
    private let activity = CMMotionActivityManager()
    private let jumps = JumpWatcher()

    private var lastSpeed: Double?
    private var lastSpeedAt: Int64?

    /// Tracking began (true) or ended (false), with the moment it did. Photos follow it.
    var onTrackingChanged: ((_ tracking: Bool, _ at: Int64) -> Void)?
    /// Once a minute or so while tracking.
    var onTick: (() -> Void)?
    private let altimeter = CMAltimeter()
    private let paths: AppPaths
    private let log: DebugLog
    private let store: TrackStore?
    private let model: AppModel
    private let uploader: Uploader
    private let notifier: Notifier
    private let network: NetworkMonitor
    private let defaults = UserDefaults.standard

    // Hardware state
    private var updating = false
    private var backgroundUpdates = false
    private var currentAccuracy: CLLocationAccuracy = -1
    private var slcOn = false
    private var regionCenter: CLLocationCoordinate2D?
    private var motionOn = false
    private var lastMotionMoving: Bool?
    private var baroOn = false
    private var lastPressure: (hPa: Double, at: Date)?
    private var bgActivity: AnyObject?
    private var serviceSession: AnyObject?
    private var serviceSessionAlways = false
    private var diagTask: Task<Void, Never>?
    private var lastDiagnostic = ""
    private var locationServicesOn = true
    private var backgroundRestricted = false

    // Timers and bookkeeping
    private var wakeTimer: Timer?
    private var lastTickAt: Int64?
    private var lastWatchdogArm = Date.distantPast
    private var lastPersist = Date.distantPast
    private var recordedSinceCount = 0
    private var handOffAfterProcess = false
    private var observers: [NSObjectProtocol] = []

    // START flow
    private var collectingStartFix = false
    private var startBest: Fix?
    private var startGoodAccuracy = 50.0
    private let startFixWait = OneShot<Fix?>()
    private let authWait = OneShot<Void>()
    private let resignWait = OneShot<Bool>()
    private let activeWait = OneShot<Void>()

    /// Region drawn around the pause spot: leaving it wakes the app if iOS had ended it.
    private let pauseRegionRadiusM: CLLocationDistance = 150
    private let regionID = "pause-spot"
    /// A START fix older than this is not trusted.
    private let startFixMaxAgeMs: Int64 = 15_000

    init(paths: AppPaths, log: DebugLog, store: TrackStore?, model: AppModel, uploader: Uploader,
         notifier: Notifier, network: NetworkMonitor) {
        self.paths = paths
        self.log = log
        self.store = store
        self.model = model
        self.uploader = uploader
        self.notifier = notifier
        self.network = network
        let saved = JSONFile.load(MachineState.self, from: paths.state) ?? MachineState()
        machine = TrackerMachine(state: saved, config: model.config)
        snapshot = saved
        super.init()
        manager.delegate = self
        manager.activityType = .fitness
        manager.pausesLocationUpdatesAutomatically = false
        manager.showsBackgroundLocationIndicator = true
        manager.distanceFilter = kCLDistanceFilterNone
        authStatus = manager.authorizationStatus
        preciseLocation = manager.accuracyAuthorization == .fullAccuracy
        UIDevice.current.isBatteryMonitoringEnabled = true
        backgroundRefresh = UIApplication.shared.backgroundRefreshStatus
        observeSystem()
        jumps.onJump = { [weak self] j in onMain { self?.jumped(j) } }
    }

    // MARK: - Launch and lifecycle

    /// Every launch, including a background relaunch by iOS for a location event.
    func launched(byLocationEvent: Bool) {
        // A pause-spot region left by the last run: remember it so it is replaced or removed.
        if let r = manager.monitoredRegions.first(where: { $0.identifier == regionID }) as? CLCircularRegion {
            regionCenter = r.center
        }
        if machine.isTracking {
            beginSessions()  // first thing: on a background launch iOS ends a session not re-taken at once
            log.add("tracker", "picking up the \(machine.state.rawValue) session after launch")
            machine.restore(now: nowMs())
            // Running again, so "app closed" no longer holds; the map hears it on the next ping.
            if machine.s.fault == .appClosed { machine.setFault(currentFault(), now: nowMs()) }
            process("restore")
            if machine.isTracking {
                notifier.resumedAfterRestart()
                if manager.accuracyAuthorization == .reducedAccuracy { notifier.permissionProblem(.approximate) }
            }
        }
        if !machine.isTracking {
            // Not tracking (or the restore just stopped it, say for day over): nothing may stay
            // registered from the last run, or iOS keeps waking the app for nothing.
            manager.stopMonitoringSignificantLocationChanges()
            for r in manager.monitoredRegions { manager.stopMonitoring(for: r) }
            regionCenter = nil
            slcOn = false
            endSessions()
            notifier.disarmWatchdog()
        }
        refreshBattery()
        refreshLocationServices()
        Task { await model.refreshConfig(reason: "launch") }
        logEnvironment()
        publish()
    }

    func appWillTerminate() {
        persist(force: true)
        if machine.isTracking {
            log.add("app", "closed while tracking (swiped away, or ended by iOS)")
            notifier.appClosedWhileTracking()
            // Tell the map right away (contract fault app_closed); the event also stays queued.
            machine.setFault(.appClosed, now: nowMs())
            var ping: LivePing?
            var events: [EventIn] = []
            for o in machine.drain() {
                switch o {
                case .ping(let p): ping = p
                case .event(let e): events.append(e); uploader.store(event: e)
                case .log(let m): log.add("tracker", m)
                default: break
                }
            }
            uploader.sendBeforeExit(ping: ping, events: events, timeout: 2)
            persist(force: true)
        } else {
            log.add("app", "closed")
        }
        log.flush()
    }

    private func observeSystem() {
        let nc = NotificationCenter.default
        func on(_ name: Notification.Name, _ f: @escaping @MainActor () -> Void) {
            observers.append(nc.addObserver(forName: name, object: nil, queue: .main) { _ in onMain(f) })
        }
        on(UIDevice.batteryLevelDidChangeNotification) { [weak self] in self?.refreshBattery() }
        on(UIDevice.batteryStateDidChangeNotification) { [weak self] in self?.refreshBattery() }
        on(Notification.Name.NSProcessInfoPowerStateDidChange) { [weak self] in
            guard let self else { return }
            self.lowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
            self.log.add("battery", "Low Power Mode \(self.lowPowerMode ? "on" : "off")")
        }
        on(UIApplication.backgroundRefreshStatusDidChangeNotification) { [weak self] in
            guard let self else { return }
            self.backgroundRefresh = UIApplication.shared.backgroundRefreshStatus
            self.log.add("app", "Background App Refresh \(Texts.refreshName(self.backgroundRefresh))")
        }
        on(UIApplication.didEnterBackgroundNotification) { [weak self] in self?.enteredBackground() }
        on(UIApplication.willEnterForegroundNotification) { [weak self] in self?.enteringForeground() }
        on(UIApplication.willResignActiveNotification) { [weak self] in self?.resignWait.resumeAll(true) }
        on(UIApplication.didBecomeActiveNotification) { [weak self] in self?.activeWait.resumeAll(()) }
    }

    private func enteredBackground() {
        persist(force: true)
        if !machine.isTracking { uploader.handOffToBackground(reason: "app closed to the background") }
    }

    private func enteringForeground() {
        refreshBattery()
        backgroundRefresh = UIApplication.shared.backgroundRefreshStatus
        lowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
        motionStatus = CMMotionActivityManager.authorizationStatus()
        Task { await notifier.refreshStatus() }
        Task { await model.refreshConfig(reason: "back on screen") }
        uploader.flush(reason: "back on screen", force: true)
        refreshLocationServices()
        if machine.isTracking { notifier.clearClosedNotices() }
    }

    func configUpdated(_ c: TrackerConfig) {
        machine.setConfig(c, now: nowMs())
        process("config")
    }

    func resendStatePingIfOwed() {
        uploader.resend(machine.currentPing(now: nowMs()))
    }

    // MARK: - START / STOP

    func startTapped() {
        guard !starting, !machine.isTracking else { return }
        Task { await runStart() }
    }

    func stopTapped() {
        guard machine.isTracking else { return }
        machine.stop(now: nowMs())
        process("STOP")
    }

    func clearRefusal() { refusal = nil }

    private func runStart() async {
        starting = true
        refusal = nil
        startMessage = "Getting your trip…"
        defer {
            starting = false
            startMessage = nil
            collectingStartFix = false
            applyHardware()
            publish()
        }
        log.add("tracker", "START tapped")
        if model.config == nil {
            await model.refreshConfig(reason: "START")
        } else {
            // Weak signal at the base: give the refresh a few seconds, then go with the saved copy.
            let refreshed = OneShot<Void>()
            Task {
                await model.refreshConfig(reason: "START")
                refreshed.resumeAll(())
            }
            await refreshed.wait(timeout: 4) { () }
        }
        if let c = model.config { machine.setConfig(c, now: nowMs()) }
        refreshBattery()
        if let r = machine.precheck(now: nowMs()) {
            return refuse(r)
        }
        startMessage = nil
        // Only location blocks START. Always, Motion and Notifications are asked once tracking runs.
        if manager.authorizationStatus == .notDetermined {
            manager.requestWhenInUseAuthorization()
            await authWait.wait(timeout: 180) { () }
        }
        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            break
        default:
            refusal = "Location is off for Corduroy. Turn it on in Settings, then tap START."
            log.add("tracker", "START refused: location permission \(Texts.authName(manager.authorizationStatus))")
            return
        }
        if manager.accuracyAuthorization == .reducedAccuracy {
            await requestFullAccuracy()
            if manager.accuracyAuthorization == .reducedAccuracy {
                refusal = "Turn on Precise Location for Corduroy in Settings, then tap START."
                log.add("tracker", "START refused: approximate location only")
                return
            }
        }
        startMessage = "Finding you…"
        startBest = nil
        startGoodAccuracy = machine.tunables?.outsideMinAccuracyM ?? 50
        collectingStartFix = true
        applyHardware()
        let timeout = TimeInterval(machine.tunables?.startFixTimeout ?? TunableDefaults.startFixTimeoutS)
        let fix = await startFixWait.wait(timeout: timeout) { [weak self] in self?.startBest }
        collectingStartFix = false
        if let r = machine.start(fix: fix, now: nowMs()) {
            return refuse(r)
        }
        log.add("tracker", "START: riding (fix ±\(Int(fix?.acc ?? -1)) m)")
        process("START")
        #if DEBUG
        if defaults.bool(forKey: "CorduroyTestQuiet") { return }  // screenshots in a headless simulator
        #endif
        Task { await askRemainingPermissions() }
    }

    private func refuse(_ r: StartRefusal) {
        refusal = Texts.refusal(r, clock: machine.clock)
        log.add("tracker", "START refused: \(r)")
    }

    // MARK: - Permissions

    /// The setup screen: When In Use first, then Always, then Motion, then Notifications, one at a time.
    func ensurePermissions() async {
        if manager.authorizationStatus == .notDetermined {
            manager.requestWhenInUseAuthorization()
            await authWait.wait(timeout: 180) { () }
        }
        await askRemainingPermissions()
    }

    /// Always (once, after When In Use), Motion, Notifications. Each waits for the one before.
    private func askRemainingPermissions() async {
        if manager.authorizationStatus == .authorizedWhenInUse, !defaults.bool(forKey: "askedAlways") {
            defaults.set(true, forKey: "askedAlways")
            manager.requestAlwaysAuthorization()
            await waitForPrompt()
        }
        if CMMotionActivityManager.isActivityAvailable(), CMMotionActivityManager.authorizationStatus() == .notDetermined {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                activity.queryActivityStarting(from: Date(timeIntervalSinceNow: -600), to: Date(), to: .main) { _, _ in
                    c.resume()
                }
            }
            log.add("permission", "motion \(Texts.motionName(CMMotionActivityManager.authorizationStatus()))")
        }
        motionStatus = CMMotionActivityManager.authorizationStatus()
        await notifier.requestIfUndetermined()
        applyHardware()  // motion and barometer start now that they are allowed
    }

    /// If iOS shows a prompt the app stops being active; wait until it is answered.
    private func waitForPrompt() async {
        let shown = await resignWait.wait(timeout: 1.5) { false }
        if shown { await activeWait.wait(timeout: 120) { () } }
    }

    private func requestFullAccuracy() async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            manager.requestTemporaryFullAccuracyAuthorization(withPurposeKey: "Tracking") { _ in c.resume() }
        }
        preciseLocation = manager.accuracyAuthorization == .fullAccuracy
    }

    func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }

    // MARK: - The loop

    private func process(_ reason: String) {
        let outputs = machine.drain()
        var transitioned = false
        for o in outputs {
            switch o {
            case .record(let f):
                record(f)
            case .ping(let p):
                uploader.sendPing(p)
            case .event(let e):
                uploader.queue(event: e)
            case .notifyStop(let r, let at):
                notifier.trackingEnded(r, body: Texts.stopNotice(r, at: at, resort: machine.s.sessionResort?.resort,
                                                                  config: machine.config, clock: machine.clock))
            case .transition(let from, let to, let note):
                transitioned = true
                log.add("state", "\(from.rawValue) -> \(to.rawValue): \(Texts.noteLog(note))")
                transitionHappened(from: from, to: to)
            case .lowPowerChanged(let on):
                log.add("battery", on ? "saving battery: one fix every \(machine.effectiveIntervalMs / 1000) s; jump detection stays on"
                                      : "back to full rate")
            case .log(let s):
                log.add("tracker", s)
            }
        }
        applyHardware()
        scheduleWake()
        updateWatchdog()
        persist(force: transitioned)
        publish()
        if handOffAfterProcess {
            // After the loop, so the stop's own state event is in the store and goes along.
            handOffAfterProcess = false
            if UIApplication.shared.applicationState == .background {
                uploader.handOffToBackground(reason: "tracking stopped")
            }
        }
    }

    private func transitionHappened(from: TrackerState, to: TrackerState) {
        switch to {
        case .riding, .paused:
            if from == .off || from == .stopped {
                beginSessions()
                notifier.clearClosedNotices()
                lastTickAt = nil  // no "asleep" from the time it was off
                updateFault()
                onTrackingChanged?(true, machine.s.sessionStart ?? nowMs())
            }
        case .stopped:
            onTrackingChanged?(false, machine.s.note?.t ?? nowMs())
            endSessions()
            notifier.disarmWatchdog()
            lastWatchdogArm = .distantPast
            uploader.flush(reason: "stopped", force: true)
            handOffAfterProcess = true
        case .off:
            break
        }
    }

    private func tick() {
        let now = nowMs()
        if machine.isTracking, let gap = WakePlanner.sleptFor(lastTick: lastTickAt, now: now) {
            // Ticks come at least once a minute while tracking; a long gap means iOS suspended us.
            log.add("app", "asleep for \(gap / 60_000) min (iOS suspended the app)")
            if gap >= Int64(machine.tunables?.watchdog ?? TunableDefaults.watchdogS) * 1000 {
                notifier.resumedAfterRestart()  // the safety-net notice went off meanwhile: replace it
            }
        }
        lastTickAt = now
        wakeTimer = nil
        refreshBattery()
        machine.tick(now: now)
        process("tick")
        if machine.isTracking {
            uploader.maybePeriodicFlush()
            if uploader.statePingOwed { resendStatePingIfOwed() }
            onTick?()
        }
    }

    private func record(_ f: Fix) {
        guard let store else { return }
        do {
            try store.insert(f)
        } catch {
            log.add("store", "could not save a point: \(error)")
        }
        recordedSinceCount += 1
        if recordedSinceCount >= 10 {
            recordedSinceCount = 0
            uploader.refreshCounts()
            if store.unbatchedCount() >= (machine.tunables?.batchMaxPoints ?? 3600) { uploader.flush(reason: "full batch") }
        }
    }

    private func scheduleWake() {
        guard machine.isTracking else {
            wakeTimer?.invalidate()
            wakeTimer = nil
            return
        }
        let now = nowMs()
        let armed = wakeTimer.flatMap { $0.isValid ? ResortClock.ms($0.fireDate) : nil }
        guard let target = WakePlanner.plan(nextWake: machine.nextWake(now: now), now: now,
                                            lastTick: lastTickAt, armed: armed) else { return }
        let fire = Date(timeIntervalSince1970: Double(target) / 1000 + 0.05)
        wakeTimer?.invalidate()
        let t = Timer(fire: fire, interval: 0, repeats: false) { [weak self] _ in
            onMain { self?.tick() }
        }
        t.tolerance = 0.5
        RunLoop.main.add(t, forMode: .common)
        wakeTimer = t
    }

    private func updateWatchdog() {
        if machine.isTracking {
            if Date().timeIntervalSince(lastWatchdogArm) >= 60 {
                notifier.armWatchdog(after: machine.tunables?.watchdog ?? TunableDefaults.watchdogS)
                lastWatchdogArm = Date()
            }
        } else if lastWatchdogArm != .distantPast {
            notifier.disarmWatchdog()
            lastWatchdogArm = .distantPast
        }
    }

    private func persist(force: Bool) {
        guard force || Date().timeIntervalSince(lastPersist) >= 15 else { return }
        do {
            try JSONFile.save(machine.s, to: paths.state)
            lastPersist = Date()
        } catch {
            log.add("store", "could not save tracker state: \(error)")
        }
    }

    private func publish() {
        if snapshot != machine.s { snapshot = machine.s }
    }

    // MARK: - Hardware

    private func applyHardware() {
        let tracking = machine.isTracking
        let mode: GPSMode = collectingStartFix ? .high : machine.gpsMode
        if mode != gpsMode { log.add("gps", "\(gpsMode.rawValue) -> \(mode.rawValue)") }
        gpsMode = mode
        switch mode {
        case .off:
            if updating {
                manager.stopUpdatingLocation()
                updating = false
                currentAccuracy = -1
            }
            if backgroundUpdates {
                manager.allowsBackgroundLocationUpdates = false
                backgroundUpdates = false
            }
        case .keepAlive, .high:
            if !backgroundUpdates {
                manager.allowsBackgroundLocationUpdates = true
                backgroundUpdates = true
            }
            // Keep-alive at 100 m, not 3 km: iOS 16.4+ may suspend an app at 3 km accuracy that also
            // has significant-change monitoring on. Its rough fixes are ignored while Paused anyway.
            let acc = mode == .high ? kCLLocationAccuracyBest : kCLLocationAccuracyHundredMeters
            if !updating || currentAccuracy != acc {
                manager.desiredAccuracy = acc
                currentAccuracy = acc
                manager.startUpdatingLocation()
                updating = true
            }
        }

        let always = manager.authorizationStatus == .authorizedAlways
        let wantSLC = tracking && always && CLLocationManager.significantLocationChangeMonitoringAvailable()
        if wantSLC != slcOn {
            if wantSLC { manager.startMonitoringSignificantLocationChanges() } else { manager.stopMonitoringSignificantLocationChanges() }
            slcOn = wantSLC
            log.add("gps", "restart-on-move \(wantSLC ? "on" : "off")")
        }
        updatePauseRegion(always: always)

        if tracking { startMotion() } else { stopMotion() }
        if machine.state == .riding || collectingStartFix { startBarometer() } else { stopBarometer() }

        // Jumps while Riding, also while saving battery (contract 0.3.3); each one must come while moving.
        if machine.state == .riding, let settings = machine.config?.tunables.jumpSettings, jumps.available {
            if !jumps.running {
                log.add("motion", "jump detection on (\(settings.minAirtimeMs) to \(settings.maxAirtimeMs) ms under \(settings.freefallG) g)"
                        + (machine.s.lowPower ? ", also while saving battery" : ""))
            }
            jumps.start(settings)
        } else if jumps.running {
            jumps.stop()
            log.add("motion", "jump detection off")
        }
    }

    /// A jump while Riding and moving: a contract `jump` event (`t` is takeoff). Goes up with the
    /// state events.
    private func jumped(_ j: JumpDetector.Jump) {
        guard machine.state == .riding, let t = machine.config?.tunables else { return }
        let now = nowMs()
        guard JumpDetector.whileMoving(speed: lastSpeed, speedAt: lastSpeedAt, now: now, moveSpeed: t.moveSpeed,
                                       fixIntervalMs: machine.effectiveIntervalMs) else {
            log.add("jump", String(format: "%.2f s free fall while not moving: not a jump", Double(j.airtimeMs) / 1000))
            return
        }
        uploader.queue(event: machine.jumpEvent(takeoff: j.takeoff, airtimeMs: j.airtimeMs))
        log.add("jump", String(format: "%.2f s in the air", Double(j.airtimeMs) / 1000))
    }

    private func updatePauseRegion(always: Bool) {
        var want: CLLocationCoordinate2D?
        if machine.state == .paused, always, CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self),
           let a = machine.s.anchor {
            want = CLLocationCoordinate2D(latitude: a.lat, longitude: a.lon)
        }
        if let w = want {
            if let c = regionCenter, c.latitude == w.latitude, c.longitude == w.longitude { return }
            let r = CLCircularRegion(center: w, radius: pauseRegionRadiusM, identifier: regionID)
            r.notifyOnEntry = false
            r.notifyOnExit = true
            manager.startMonitoring(for: r)
            regionCenter = w
        } else if regionCenter != nil {
            for r in manager.monitoredRegions where r.identifier == regionID { manager.stopMonitoring(for: r) }
            regionCenter = nil
        }
    }

    private func startMotion() {
        // Only once allowed: asking is left to the permission flow so prompts never stack up.
        guard !motionOn, CMMotionActivityManager.isActivityAvailable(),
              CMMotionActivityManager.authorizationStatus() == .authorized else { return }
        activity.startActivityUpdates(to: .main) { [weak self] a in
            guard let a else { return }
            let moving = (a.walking || a.running || a.cycling || a.automotive) && a.confidence != .low
            onMain { self?.motionUpdate(moving: moving) }
        }
        motionOn = true
    }

    private func stopMotion() {
        guard motionOn else { return }
        activity.stopActivityUpdates()
        motionOn = false
        lastMotionMoving = nil
    }

    private func motionUpdate(moving: Bool) {
        if moving != lastMotionMoving {
            lastMotionMoving = moving
            log.add("motion", moving ? "moving" : "still")
        }
        guard moving, machine.isTracking else { return }
        machine.cue(.motion, now: nowMs())
        process("motion")
    }

    private func startBarometer() {
        guard !baroOn, CMAltimeter.isRelativeAltitudeAvailable(),
              CMAltimeter.authorizationStatus() == .authorized else { return }
        altimeter.startRelativeAltitudeUpdates(to: .main) { [weak self] data, error in
            let hPa = data.map { $0.pressure.doubleValue * 10 }
            let message = error?.localizedDescription
            onMain {
                guard let self else { return }
                if let hPa {
                    self.lastPressure = (hPa, Date())
                } else if let message {
                    self.log.add("sensors", "barometer stopped: \(message)")
                    self.altimeter.stopRelativeAltitudeUpdates()
                    self.baroOn = false
                }
            }
        }
        baroOn = true
    }

    private func stopBarometer() {
        guard baroOn else { return }
        altimeter.stopRelativeAltitudeUpdates()
        baroOn = false
    }

    // MARK: - Location sessions (iOS 17 and 18)

    private func beginSessions() {
        if #available(iOS 17.0, *), bgActivity == nil {
            bgActivity = CLBackgroundActivitySession()
        }
        if #available(iOS 18.0, *) {
            let always = manager.authorizationStatus == .authorizedAlways
            if serviceSession == nil || (always && !serviceSessionAlways) {
                let s = CLServiceSession(authorization: always ? .always : .whenInUse, fullAccuracyPurposeKey: "Tracking")
                (serviceSession as? CLServiceSession)?.invalidate()
                serviceSession = s
                serviceSessionAlways = always
                watchDiagnostics(s)
            }
        }
    }

    private func endSessions() {
        if #available(iOS 17.0, *), let s = bgActivity as? CLBackgroundActivitySession { s.invalidate() }
        bgActivity = nil
        if #available(iOS 18.0, *), let s = serviceSession as? CLServiceSession { s.invalidate() }
        serviceSession = nil
        serviceSessionAlways = false
        diagTask?.cancel()
        diagTask = nil
    }

    @available(iOS 18.0, *)
    private func watchDiagnostics(_ s: CLServiceSession) {
        diagTask?.cancel()
        diagTask = Task { [weak self] in
            do {
                for try await d in s.diagnostics {
                    var flags: [String] = []
                    if d.authorizationDenied { flags.append("denied") }
                    if d.authorizationDeniedGlobally { flags.append("location services off") }
                    if d.authorizationRestricted { flags.append("restricted") }
                    if d.insufficientlyInUse { flags.append("not in use") }
                    if d.fullAccuracyDenied { flags.append("approximate only") }
                    if d.alwaysAuthorizationDenied { flags.append("Always declined") }
                    if d.authorizationRequestInProgress { flags.append("asking") }
                    let text = flags.isEmpty ? "ok" : flags.joined(separator: ", ")
                    let restricted = d.insufficientlyInUse
                    await MainActor.run {
                        guard let self else { return }
                        if restricted != self.backgroundRestricted {
                            // iOS says it won't deliver location while the app is in the background.
                            self.backgroundRestricted = restricted
                            self.updateFault()
                        }
                        guard text != self.lastDiagnostic else { return }
                        self.lastDiagnostic = text
                        self.log.add("gps", "location session: \(text)")
                    }
                }
            } catch {}
        }
    }

    // MARK: - Location callbacks

    private func handle(_ locations: [CLLocation]) {
        let now = nowMs()
        for l in locations {
            guard let f = makeFix(l) else { continue }
            lastFixAt = l.timestamp
            lastFixAccuracy = l.horizontalAccuracy
            if let v = f.spd, f.spdAcc.map({ $0 <= max(v, 0.5) / 2 }) ?? true {
                // For jumps: only while moving (a phone dropped in the lift line is not a jump).
                lastSpeed = v
                lastSpeedAt = f.t
            }
            if collectingStartFix { considerStartFix(f, now: now) }
            machine.fix(f, now: now)
        }
        process("fix")
    }

    private func makeFix(_ l: CLLocation) -> Fix? {
        guard l.horizontalAccuracy >= 0, CLLocationCoordinate2DIsValid(l.coordinate) else { return nil }
        var pressure: Double?
        if let lp = lastPressure, abs(lp.at.timeIntervalSince(l.timestamp)) <= 5 { pressure = lp.hPa }
        return Fix(t: Int64((l.timestamp.timeIntervalSince1970 * 1000).rounded()),
                   lat: l.coordinate.latitude, lon: l.coordinate.longitude,
                   alt: l.verticalAccuracy > 0 ? l.altitude : nil,
                   p: pressure,
                   spd: l.speed >= 0 ? l.speed : nil,
                   acc: l.horizontalAccuracy,
                   spdAcc: l.speedAccuracy >= 0 ? l.speedAccuracy : nil)
    }

    private func considerStartFix(_ f: Fix, now: Int64) {
        guard now - f.t <= startFixMaxAgeMs else { return }
        let acc = f.acc ?? .infinity
        if acc < (startBest?.acc ?? .infinity) { startBest = f }
        if acc <= startGoodAccuracy { startFixWait.resumeAll(f) }
    }

    private func authorizationChanged() {
        let st = manager.authorizationStatus
        let precise = manager.accuracyAuthorization == .fullAccuracy
        let prevSt = authStatus
        let prevPrecise = preciseLocation
        authStatus = st
        preciseLocation = precise
        if st != prevSt || precise != prevPrecise {
            log.add("permission", "location \(Texts.authName(st))\(precise ? "" : ", approximate")")
        }
        if st != .notDetermined { authWait.resumeAll(()) }
        refreshLocationServices()
        guard machine.isTracking else { return }
        if st != prevSt {
            if st == .denied || st == .restricted {
                notifier.permissionProblem(.locationOff)
            } else if st == .authorizedWhenInUse && prevSt == .authorizedAlways {
                notifier.permissionProblem(.whileUsing)
            }
        }
        if prevPrecise && !precise { notifier.permissionProblem(.approximate) }
        if st == .authorizedAlways { beginSessions() }
        applyHardware()
        updateFault()
    }

    // MARK: - Faults (contract TrackerFault)

    /// Location Services on or off for the whole phone. Asked off the main thread: Apple warns the
    /// call can block.
    private func refreshLocationServices() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let on = CLLocationManager.locationServicesEnabled()
            DispatchQueue.main.async {
                guard let self else { return }
                if on != self.locationServicesOn {
                    self.locationServicesOn = on
                    self.log.add("permission", "Location Services \(on ? "on" : "off") for the whole phone")
                }
                self.updateFault()
            }
        }
    }

    /// Why the phone can't record right now, if it can't. In order of what the rider must fix first.
    private func currentFault() -> TrackerFault? {
        switch manager.authorizationStatus {
        case .denied, .restricted, .notDetermined:
            return locationServicesOn ? .noPermission : .locationOff
        default:
            break
        }
        if manager.accuracyAuthorization == .reducedAccuracy { return .approximateLocation }
        if backgroundRestricted { return .backgroundRestricted }
        return nil
    }

    private func updateFault() {
        guard machine.isTracking else { return }
        let f = currentFault()
        guard f != machine.s.fault else { return }
        machine.setFault(f, now: nowMs())
        process("fault")
    }

    private func locationFailed(_ error: Error) {
        let code = (error as? CLError)?.code
        if code == .locationUnknown { return }  // transient: iOS keeps trying
        log.add("gps", "location error: \(error.localizedDescription)")
        if code == .denied { authorizationChanged() }
    }

    private func regionExited(_ region: CLRegion) {
        guard region.identifier == regionID else { return }
        log.add("gps", "left the pause spot region")
        machine.cue(.regionExit, now: nowMs())
        process("region")
    }

    // MARK: - Battery and environment

    private func refreshBattery() {
        let d = UIDevice.current
        let level = d.batteryLevel < 0 ? nil : Int((d.batteryLevel * 100).rounded())
        let b = BatteryReading(level: level, charging: d.batteryState == .charging || d.batteryState == .full)
        if b != battery { battery = b }
        guard b != machine.s.battery else { return }
        if let old = machine.s.battery, old.charging != b.charging {
            log.add("battery", b.charging ? "charging" : "unplugged")
        }
        machine.battery(b, now: nowMs())
        process("battery")
    }

    private func logEnvironment() {
        log.add("app", "location \(Texts.authName(manager.authorizationStatus))\(preciseLocation ? "" : ", approximate"), "
                + "motion \(Texts.motionName(CMMotionActivityManager.authorizationStatus())), "
                + "Background App Refresh \(Texts.refreshName(backgroundRefresh)), "
                + "Low Power Mode \(lowPowerMode ? "on" : "off"), "
                + "battery \(battery?.level.map { "\($0)%" } ?? "unknown")\(battery?.charging == true ? " charging" : ""), "
                + network.summary)
    }
}

extension TrackerController: CLLocationManagerDelegate {
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        onMain { [weak self] in self?.handle(locations) }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        onMain { [weak self] in self?.authorizationChanged() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        onMain { [weak self] in self?.locationFailed(error) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
        onMain { [weak self] in self?.regionExited(region) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, monitoringDidFailFor region: CLRegion?,
                                     withError error: Error) {
        let message = error.localizedDescription
        onMain { [weak self] in self?.log.add("gps", "pause spot region failed: \(message)") }
    }

    nonisolated func locationManagerDidPauseLocationUpdates(_ manager: CLLocationManager) {
        // Should never happen (automatic pausing is off). If it does, say so and turn it back on.
        onMain { [weak self] in
            guard let self else { return }
            self.log.add("gps", "iOS paused location updates; restarting them")
            self.updating = false
            self.applyHardware()
        }
    }
}

/// Runs main-actor work from callbacks that iOS already delivers on the main thread.
func onMain(_ body: @escaping @MainActor () -> Void) {
    if Thread.isMainThread {
        MainActor.assumeIsolated { body() }
    } else {
        DispatchQueue.main.async { MainActor.assumeIsolated { body() } }
    }
}

/// One-shot waits with a timeout, resumed exactly once each.
@MainActor
final class OneShot<T> {
    private var waiting: [UUID: CheckedContinuation<T, Never>] = [:]

    func wait(timeout: TimeInterval, onTimeout: @escaping @MainActor () -> T) async -> T {
        let id = UUID()
        return await withCheckedContinuation { c in
            waiting[id] = c
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
                onMain { self?.resume(id, onTimeout()) }
            }
        }
    }

    func resumeAll(_ value: T) {
        let all = waiting
        waiting.removeAll()
        for c in all.values { c.resume(returning: value) }
    }

    private func resume(_ id: UUID, _ value: T) {
        waiting.removeValue(forKey: id)?.resume(returning: value)
    }
}
