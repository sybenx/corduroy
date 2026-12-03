import Foundation

// The tracker rules, as a pure value type. No CoreLocation, no clocks, no I/O: the app feeds it
// fixes, motion cues, battery readings and ticks with an explicit `now` (UTC ms), executes what
// comes out of `drain()`, and puts the GPS in `gpsMode`. Every rule is unit tested with a fake
// clock in CorduroyTests/TrackerMachineTests.swift.
//
// States: Off -> START -> Riding <-> Paused -> Stopped (only START restarts).
// Stops happen for exactly four reasons: boundary, day_over, user, low_battery.

struct BatteryReading: Codable, Equatable {
    /// 0...100, nil when the phone does not report it (the simulator).
    var level: Int?
    var charging: Bool
}

/// What the location hardware should be doing.
enum GPSMode: String, Codable, Equatable {
    /// Location fully off.
    case off
    /// Coarse location only (about 100 m: Wi-Fi and cell, GPS now and then). Low power, and it keeps
    /// iOS from suspending the app, so timers, motion updates and the next GPS check keep running.
    case keepAlive
    /// Best accuracy, about one fix per second.
    case high
}

/// Engineering constants that are not behavior rules. Behavior thresholds live in `Tunables`.
enum Mechanics {
    /// Fix intervals this long or longer turn the GPS off between fixes (battery saving mode).
    static let samplingThresholdMs: Int64 = 10_000
    /// In that mode, the GPS turns on this long before the next fix is due.
    static let sampleLeadMs: Int64 = 5_000
    /// Cached fixes older than this are ignored.
    static let maxFixAgeMs: Int64 = 600_000
    /// A clock moving backwards by more than this re-anchors the timers.
    static let clockJumpMs: Int64 = 60_000
    /// iOS delivers 1 Hz fixes a few ms early now and then.
    static let recordToleranceMs: Int64 = 100
}

/// When the app's one wake-up timer should fire. Pure, so it is unit tested.
enum WakePlanner {
    /// Ticks run at most this often.
    static let minTickGapMs: Int64 = 1_000
    /// Even with nothing due, wake this often (battery check, safety-net notification, uploads).
    static let heartbeatMs: Int64 = 60_000

    /// The fire time (UTC ms) to arm, or nil to keep the armed timer.
    /// - An armed timer is never pushed later: location callbacks arriving every second must not
    ///   starve a check that is due.
    /// - The one-second floor counts from the last tick, not from now, for the same reason.
    static func plan(nextWake: Int64?, now: Int64, lastTick: Int64?, armed: Int64?) -> Int64? {
        var target = min(nextWake ?? now + heartbeatMs, now + heartbeatMs)
        if let lastTick { target = max(target, lastTick + minTickGapMs) }
        if let armed, armed <= target + 500 { return nil }
        return target
    }

    /// While tracking, ticks come at least once a heartbeat. A gap far longer than that means iOS
    /// had the app suspended (or the phone was off). Returns the gap in ms, nil for a normal one.
    static func sleptFor(lastTick: Int64?, now: Int64) -> Int64? {
        guard let lastTick else { return nil }
        let gap = now - lastTick
        return gap > 2 * heartbeatMs ? gap : nil
    }
}

/// A short stretch of best-accuracy GPS while the hardware is otherwise coarse.
struct GPSWindow: Codable, Equatable {
    enum Purpose: String, Codable { case probe, sample }
    /// `probe`: Paused, checking whether the rider moved. `sample`: battery saving, taking the next fix.
    var purpose: Purpose
    var openedAt: Int64
    var deadline: Int64
    var best: Fix?
}

/// Why the tracker is in its current state. Shown on screen.
struct TransitionNote: Codable, Equatable {
    enum Kind: String, Codable { case started, still, moved, boundary, dayOver, userStop, lowBattery }
    var kind: Kind
    var t: Int64
    var meters: Double?
    var speed: Double?
    var seconds: Int?
}

enum StartRefusal: Equatable {
    case alreadyTracking
    case noConfig
    case dayOver(at: Int64)
    case batteryLow(pct: Int)
    case noFix
    /// Outside every resort's boundary plus buffer (0.5.0). `nearest` is the closest resort with a
    /// map and how far past its buffer the rider is; nil when the server has no resorts at all.
    case outside(nearest: String?, meters: Double?)
    /// The session resort's timezone or lifts-close time cannot be read (contract 0.3.2).
    case badConfig
}

enum TrackerOutput: Equatable {
    /// Write this fix to the local store (it is inside, accurate enough and due).
    case record(Fix)
    /// Send this live ping now.
    case ping(LivePing)
    /// Queue this state event for upload.
    case event(EventIn)
    /// Show the "tracking ended" notification (never for STOP).
    case notifyStop(StopReason, at: Int64)
    case transition(from: TrackerState, to: TrackerState, note: TransitionNote)
    case lowPowerChanged(Bool)
    case log(String)
}

/// Everything the machine remembers. Persisted to disk so a relaunch picks up where it left off.
struct MachineState: Codable, Equatable {
    var state: TrackerState = .off
    var stopReason: StopReason?
    var note: TransitionNote?
    var sessionStart: Int64?
    var dayOverAt: Int64?
    /// Last time the rider was seen moving (GPS or motion).
    var lastMovementAt: Int64?
    /// Movement reference while riding; the pause spot while paused.
    var anchor: Fix?
    /// Latest fix accurate enough to judge movement.
    var lastUsable: Fix?
    /// Start of the current run of clearly-outside fixes.
    var outsideSince: Int64?
    /// How far past boundary plus buffer the last good outside fix was.
    var outsideMeters: Double?
    /// Latest recorded fix (always inside boundary plus buffer).
    var lastInside: Fix?
    var lastRecordedT: Int64?
    var lastFixT: Int64?
    var lastPingAt: Int64?
    /// A riding ping is owed but there is no inside fix yet.
    var pingPending = false
    var lowPower = false
    var window: GPSWindow?
    var nextWindowAt: Int64?
    var probeIntervalS: Int?
    var lastProbeEndedAt: Int64?
    var battery: BatteryReading?
    var lastSeenNow: Int64?
    /// Why the phone can't record right now, if it can't (contract `TrackerFault`).
    var fault: TrackerFault?
    /// The resort picked at START (0.5.0): it governs the outside rule and day over for the whole
    /// session, and its id goes on every ping and event. Kept after the stop for the last ping.
    var sessionResort: TrackerResort?

    init() {}

    /// Tolerant decoding: a state file written by an older or newer build (the weekly reinstall)
    /// keeps whatever it can instead of failing and dropping a running session.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = (try? c.decodeIfPresent(TrackerState.self, forKey: .state)) ?? .off
        stopReason = try? c.decodeIfPresent(StopReason.self, forKey: .stopReason)
        note = try? c.decodeIfPresent(TransitionNote.self, forKey: .note)
        sessionStart = try? c.decodeIfPresent(Int64.self, forKey: .sessionStart)
        dayOverAt = try? c.decodeIfPresent(Int64.self, forKey: .dayOverAt)
        lastMovementAt = try? c.decodeIfPresent(Int64.self, forKey: .lastMovementAt)
        anchor = try? c.decodeIfPresent(Fix.self, forKey: .anchor)
        lastUsable = try? c.decodeIfPresent(Fix.self, forKey: .lastUsable)
        outsideSince = try? c.decodeIfPresent(Int64.self, forKey: .outsideSince)
        outsideMeters = try? c.decodeIfPresent(Double.self, forKey: .outsideMeters)
        lastInside = try? c.decodeIfPresent(Fix.self, forKey: .lastInside)
        lastRecordedT = try? c.decodeIfPresent(Int64.self, forKey: .lastRecordedT)
        lastFixT = try? c.decodeIfPresent(Int64.self, forKey: .lastFixT)
        lastPingAt = try? c.decodeIfPresent(Int64.self, forKey: .lastPingAt)
        pingPending = (try? c.decodeIfPresent(Bool.self, forKey: .pingPending)) ?? false
        lowPower = (try? c.decodeIfPresent(Bool.self, forKey: .lowPower)) ?? false
        window = try? c.decodeIfPresent(GPSWindow.self, forKey: .window)
        nextWindowAt = try? c.decodeIfPresent(Int64.self, forKey: .nextWindowAt)
        probeIntervalS = try? c.decodeIfPresent(Int.self, forKey: .probeIntervalS)
        lastProbeEndedAt = try? c.decodeIfPresent(Int64.self, forKey: .lastProbeEndedAt)
        battery = try? c.decodeIfPresent(BatteryReading.self, forKey: .battery)
        lastSeenNow = try? c.decodeIfPresent(Int64.self, forKey: .lastSeenNow)
        fault = try? c.decodeIfPresent(TrackerFault.self, forKey: .fault)
        sessionResort = try? c.decodeIfPresent(TrackerResort.self, forKey: .sessionResort)
    }
}

struct TrackerMachine {
    struct Movement: Equatable {
        var meters: Double
        var speed: Double?
    }

    enum Cue: Equatable {
        /// The motion coprocessor reports walking, running, cycling or a vehicle.
        case motion
        /// iOS says the phone left the region drawn around the pause spot.
        case regionExit
        /// iOS reported a significant location change.
        case significantChange
    }

    private(set) var s: MachineState
    private(set) var config: TrackerConfig?
    private(set) var boundary: Boundary?
    private(set) var clock: ResortClock?
    var makeID: () -> String
    private var outbox: [TrackerOutput] = []

    init(state: MachineState = MachineState(), config: TrackerConfig? = nil,
         makeID: @escaping () -> String = { UUID().uuidString.lowercased() }) {
        s = state
        self.makeID = makeID
        if let config { applyConfig(config) }
        useSessionResort()
    }

    // MARK: - Read-only views

    var state: TrackerState { s.state }
    var isTracking: Bool { s.state == .riding || s.state == .paused }
    var tunables: Tunables? { config?.tunables }

    var effectiveIntervalMs: Int64 {
        guard let t = tunables else { return 1000 }
        return Int64(max(1, s.lowPower ? t.batteryLowFixIntervalMs : t.fixIntervalMs))
    }

    /// True when the fix interval is long enough to switch the GPS off between fixes.
    var sampling: Bool { effectiveIntervalMs >= Mechanics.samplingThresholdMs }

    var gpsMode: GPSMode {
        switch s.state {
        case .off, .stopped: return .off
        case .riding: return sampling ? (s.window != nil ? .high : .keepAlive) : .high
        case .paused: return s.window != nil ? .high : .keepAlive
        }
    }

    /// When the app should call `tick` next, at the latest.
    func nextWake(now: Int64) -> Int64? {
        guard isTracking, let t = tunables else { return nil }
        var c: [Int64] = []
        if let d = s.dayOverAt { c.append(d) }
        if let w = s.window { c.append(w.deadline) } else if let n = s.nextWindowAt { c.append(n) }
        // The boundary stop is due on time even if no fix arrives (contract 0.3: "when the timer reaches").
        if let since = s.outsideSince { c.append(since + Int64(t.outsideStopS) * 1000) }
        if s.state == .riding {
            c.append((s.lastPingAt ?? now) + Int64(t.liveIntervalS) * 1000)
            c.append((s.lastMovementAt ?? now) + Int64(t.pauseAfterStillS) * 1000)
        }
        return c.min().map { max($0, now) }
    }

    mutating func drain() -> [TrackerOutput] {
        defer { outbox.removeAll() }
        return outbox
    }

    // MARK: - Config

    mutating func setConfig(_ c: TrackerConfig, now: Int64) {
        applyConfig(c)
        guard isTracking, let t = tunables else { return }
        if let start = s.sessionStart, let d = computeDayOver(dayOf: start) { s.dayOverAt = d }
        if s.state == .riding {
            if sampling {
                if s.window == nil && s.nextWindowAt == nil { s.nextWindowAt = now }
            } else {
                if s.window?.purpose == .sample { s.window = nil }
                s.nextWindowAt = nil
            }
        } else if s.state == .paused, let p = s.probeIntervalS {
            s.probeIntervalS = min(max(p, t.pausedCheckMin), t.pausedCheckMax)
        }
        if let b = s.battery { battery(b, now: now) }
    }

    private mutating func applyConfig(_ c: TrackerConfig) {
        config = c
        if let current = s.sessionResort {
            // A fresher copy of the session resort (a retuned lifts-close, say) applies at once; a
            // config without it leaves the session as it was.
            if let fresh = c.resorts.first(where: { $0.resort.id == current.resort.id }), fresh != current {
                s.sessionResort = fresh
            }
        } else if isTracking {
            // A session from a build before 0.5.0 has no resort yet: the one it is in, else the only one.
            let here = s.lastInside ?? s.anchor
            s.sessionResort = here.flatMap { TrackerMachine.pickResort(c.resorts, fix: $0, outsideMinAccuracy: .infinity).resort }
                ?? (c.resorts.count == 1 ? c.resorts.first : nil)
        }
        useSessionResort()
    }

    /// Boundary and clock come from the session resort (none before the first START).
    private mutating func useSessionResort() {
        if let r = s.sessionResort {
            clock = ResortClock(timezone: r.resort.timezone)
            boundary = Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM)
        } else {
            clock = nil
            boundary = nil
        }
    }

    private func computeDayOver(dayOf ms: Int64) -> Int64? {
        guard let clock, let r = s.sessionResort, let t = tunables else { return nil }
        return clock.dayOverAt(dayOf: ms, liftsClose: r.resort.liftsClose, afterMin: t.dayOverAfterMin)
    }

    /// What START makes of where the rider is (0.5.0): the resort whose boundary plus buffer contains
    /// the fix (a rough fix only counts as outside when it is outside even counting its error); if
    /// several do, the nearest boundary. Otherwise the nearest resort, for the refusal.
    struct ResortPick: Equatable {
        var resort: TrackerResort?
        var nearest: String?
        var metersPastBuffer: Double?
    }

    static func pickResort(_ resorts: [TrackerResort], fix: Fix, outsideMinAccuracy: Double) -> ResortPick {
        let acc = fix.acc ?? .infinity
        let slack = acc <= outsideMinAccuracy ? 0 : acc
        var best: (TrackerResort, Double)?
        var nearest: (TrackerResort, Double)?
        for r in resorts {
            guard let b = Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM) else { continue }
            let out = b.distanceOutside(fix)
            if out <= b.bufferM + slack {
                if best == nil || out < best!.1 { best = (r, out) }
            }
            let past = out - b.bufferM
            if nearest == nil || past < nearest!.1 { nearest = (r, past) }
        }
        if let best { return ResortPick(resort: best.0, nearest: best.0.resort.name, metersPastBuffer: nil) }
        return ResortPick(resort: nil, nearest: nearest?.0.resort.name, metersPastBuffer: nearest.map { max(0, $0.1) })
    }

    // MARK: - START and STOP

    /// Everything START needs before a location fix. Nil means "go find a fix". The resort, and
    /// with it day over and the resort's timezone, is settled once the fix says where the rider is.
    func precheck(now: Int64) -> StartRefusal? {
        if isTracking { return .alreadyTracking }
        guard let c = config else { return .noConfig }
        if c.resorts.isEmpty { return .outside(nearest: nil, meters: nil) }
        if let b = s.battery, !b.charging, let lvl = b.level, lvl <= c.tunables.batteryStopPct {
            return .batteryLow(pct: lvl)
        }
        return nil
    }

    /// START with the fix the app found. Returns why not, or nil when tracking began.
    @discardableResult
    mutating func start(fix: Fix?, now: Int64) -> StartRefusal? {
        if let r = precheck(now: now) { return r }
        guard let fix else { return .noFix }
        guard let c = config else { return .noConfig }
        let t = c.tunables
        let pick = TrackerMachine.pickResort(c.resorts, fix: fix, outsideMinAccuracy: t.outsideMinAccuracyM)
        guard let resort = pick.resort, let b = Boundary(geoJSON: resort.boundary, bufferM: resort.resort.bufferM) else {
            return .outside(nearest: pick.nearest, meters: pick.metersPastBuffer)
        }
        // That resort's timezone and lifts-close must be readable, and its day not over (0.3.2, 0.5.0).
        let resortClock = ResortClock(timezone: resort.resort.timezone)
        guard resortClock.zoneKnown,
              let dayOver = resortClock.dayOverAt(dayOf: now, liftsClose: resort.resort.liftsClose, afterMin: t.dayOverAfterMin) else {
            return .badConfig
        }
        if now >= dayOver { return .dayOver(at: dayOver) }
        let out = b.distanceOutside(fix)
        let acc = fix.acc ?? .infinity

        let prev = s.state
        var n = MachineState()
        n.battery = s.battery
        n.state = .riding
        n.sessionResort = resort
        n.sessionStart = now
        n.dayOverAt = dayOver
        n.lastMovementAt = now
        n.anchor = acc <= t.outsideMinAccuracyM ? fix : nil
        n.lastUsable = n.anchor
        n.lastFixT = fix.t
        n.lastSeenNow = now
        n.lowPower = lowPower(for: s.battery)
        n.note = TransitionNote(kind: .started, t: now)
        s = n
        useSessionResort()
        emit(.transition(from: prev, to: .riding, note: n.note!))
        emit(.event(stateEvent(t: now)))
        if out <= b.bufferM && acc <= t.recordMaxAccuracy { record(fix) }
        sendPing(now)
        if sampling { s.nextWindowAt = now + effectiveIntervalMs - Mechanics.sampleLeadMs }
        return nil
    }

    mutating func stop(now: Int64) {
        guard isTracking else { return }
        sanitizeClock(now)
        enterStopped(.user, now: now, at: now)
    }

    // MARK: - Inputs

    mutating func fix(_ f: Fix, now: Int64) {
        guard isTracking, let t = tunables, let b = boundary else { return }
        sanitizeClock(now)
        if let last = s.lastFixT, f.t <= last { return }
        if now - f.t > Mechanics.maxFixAgeMs { return }
        s.lastFixT = f.t
        if dayOverCheck(now) { return }

        let dOut = b.distanceOutside(f)
        let inside = dOut <= b.bufferM
        let acc = f.acc ?? .infinity
        // Boundary rule: only fixes with good accuracy count, one way or the other.
        if acc <= t.outsideMinAccuracyM {
            if inside {
                s.outsideSince = nil
                s.outsideMeters = nil
            } else {
                let since = s.outsideSince ?? f.t
                s.outsideSince = since
                s.outsideMeters = dOut - b.bufferM
                if f.t - since >= Int64(t.outsideStopS) * 1000 {
                    enterStopped(.boundary, now: now, at: now, meters: dOut - b.bufferM)
                    return
                }
            }
        }
        switch s.state {
        case .riding: ridingFix(f, inside: inside, now: now)
        case .paused: pausedFix(f, now: now)
        default: break
        }
    }

    mutating func cue(_ c: Cue, now: Int64) {
        guard isTracking, let t = tunables else { return }
        sanitizeClock(now)
        switch s.state {
        case .riding:
            if c == .motion { s.lastMovementAt = max(s.lastMovementAt ?? now, now) }
        case .paused:
            s.probeIntervalS = t.pausedCheckMin
            guard s.window == nil else { return }
            // Motion checks are spaced at least half of paused_check_min_s apart (15 s by default).
            let earliest = c == .motion ? (s.lastProbeEndedAt ?? 0) + Int64(t.pausedCheckMin) * 500 : now
            if now >= earliest {
                openWindow(.probe, now: now)
            } else {
                s.nextWindowAt = min(s.nextWindowAt ?? earliest, earliest)
            }
        default:
            break
        }
    }

    mutating func battery(_ b: BatteryReading, now: Int64) {
        s.battery = b
        guard isTracking, let t = tunables else { return }
        sanitizeClock(now)
        if !b.charging, let lvl = b.level, lvl <= t.batteryStopPct {
            enterStopped(.lowBattery, now: now, at: now)
            return
        }
        let low = lowPower(for: b)
        guard low != s.lowPower else { return }
        s.lowPower = low
        emit(.lowPowerChanged(low))
        emit(.event(stateEvent(t: now)))
        if s.state == .riding {
            if sampling {
                if s.window?.purpose != .sample { openWindow(.sample, now: now) }
            } else {
                if s.window?.purpose == .sample { s.window = nil }
                s.nextWindowAt = nil
            }
        }
        sendPing(now)
    }

    mutating func tick(now: Int64) {
        guard isTracking, let t = tunables else { return }
        sanitizeClock(now)
        if dayOverCheck(now) { return }
        // The outside timer stops tracking when it runs out, fix or no fix (also while Paused).
        if let since = s.outsideSince, now - since >= Int64(t.outsideStopS) * 1000 {
            enterStopped(.boundary, now: now, at: now, meters: s.outsideMeters)
            return
        }
        if let w = s.window, now >= w.deadline {
            switch w.purpose {
            case .probe:
                finishProbe(w.best, now: now)
            case .sample:
                if let best = w.best { record(best) }
                closeSampleWindow(now: now)
            }
        }
        switch s.state {
        case .riding:
            checkStill(now)
            guard s.state == .riding else { return }
            if sampling, s.window == nil, let n = s.nextWindowAt, now >= n { openWindow(.sample, now: now) }
            maybePing(now)
        case .paused:
            if s.window == nil, let n = s.nextWindowAt, now >= n { openWindow(.probe, now: now) }
        default:
            break
        }
    }

    /// After the app was relaunched (by iOS or by the rider) with a session still running.
    mutating func restore(now: Int64) {
        guard isTracking, let t = tunables else { return }
        sanitizeClock(now)
        s.window = nil
        s.outsideSince = nil
        s.outsideMeters = nil
        if dayOverCheck(now) { return }
        switch s.state {
        case .riding:
            s.lastMovementAt = now
            s.lastPingAt = nil
            if sampling { openWindow(.sample, now: now) } else { s.nextWindowAt = nil }
        case .paused:
            s.probeIntervalS = t.pausedCheckMin
            openWindow(.probe, now: now)
        default:
            break
        }
    }

    /// The phone can or can't record right now (location off, no permission, approximate only,
    /// background restricted, app closed). A new fault goes out once on a `state` event, then on
    /// every ping while it lasts; clearing it sends a ping without it (contract `TrackerFault`).
    mutating func setFault(_ f: TrackerFault?, now: Int64) {
        guard f != s.fault else { return }
        s.fault = f
        guard isTracking else { return }
        sanitizeClock(now)
        if let f {
            emit(.log("can't record: \(f.rawValue)"))
            emit(.event(stateEvent(t: now, fault: f)))
        } else {
            emit(.log("can record again"))
        }
        sendPing(now)
    }

    /// A fresh ping for the current state, used to resend a state change that failed to go out.
    func currentPing(now: Int64) -> LivePing? {
        guard s.state != .off else { return nil }
        let p = makePing(now: now)
        if p.state == .riding && p.fix == nil { return nil }
        return p
    }

    // MARK: - Riding

    private mutating func ridingFix(_ f: Fix, inside: Bool, now: Int64) {
        guard let t = tunables else { return }
        let acc = f.acc ?? .infinity
        let recordable = inside && acc <= t.recordMaxAccuracy
        if sampling {
            if var w = s.window, w.purpose == .sample, f.t >= w.openedAt {
                if acc <= t.goodFixAccuracy {
                    // A good fix ends the window either way; it is only kept when inside.
                    if recordable { record(f) }
                    closeSampleWindow(now: now)
                } else if recordable && acc < (w.best?.acc ?? .infinity) {
                    w.best = f
                    s.window = w
                }
            }
        } else if recordable {
            let due = s.lastRecordedT.map { f.t - $0 >= effectiveIntervalMs - Mechanics.recordToleranceMs } ?? true
            if due { record(f) }
        }
        if acc <= t.outsideMinAccuracyM {
            if let a = s.anchor {
                if movement(from: a, to: f) != nil {
                    s.anchor = f
                    s.lastMovementAt = max(s.lastMovementAt ?? now, now)
                }
            } else {
                s.anchor = f
            }
            s.lastUsable = f
        }
        maybePing(now)
        checkStill(now)
    }

    private mutating func checkStill(_ now: Int64) {
        guard s.state == .riding, let t = tunables else { return }
        let last = s.lastMovementAt ?? s.sessionStart ?? now
        let still = now - last
        if still >= Int64(t.pauseAfterStillS) * 1000 { enterPaused(now: now, stillMs: still) }
    }

    private mutating func closeSampleWindow(now: Int64) {
        s.window = nil
        s.nextWindowAt = now + max(0, effectiveIntervalMs - Mechanics.sampleLeadMs)
    }

    // MARK: - Paused

    private mutating func enterPaused(now: Int64, stillMs: Int64) {
        guard let t = tunables else { return }
        let prev = s.state
        s.state = .paused
        if let u = s.lastUsable { s.anchor = u }
        s.window = nil
        s.probeIntervalS = t.pausedCheckMin
        s.nextWindowAt = now + Int64(t.pausedCheckMin) * 1000
        s.lastProbeEndedAt = now
        s.note = TransitionNote(kind: .still, t: now, seconds: Int(stillMs / 1000))
        emit(.transition(from: prev, to: .paused, note: s.note!))
        emit(.event(stateEvent(t: now)))
        sendPing(now)
    }

    private mutating func pausedFix(_ f: Fix, now: Int64) {
        guard let t = tunables, var w = s.window, w.purpose == .probe, f.t >= w.openedAt else { return }
        let acc = f.acc ?? .infinity
        if acc <= t.goodFixAccuracy {
            finishProbe(f, now: now)
        } else if acc <= t.outsideMinAccuracyM, acc < (w.best?.acc ?? .infinity) {
            w.best = f
            s.window = w
        }
    }

    private mutating func finishProbe(_ f: Fix?, now: Int64) {
        guard let t = tunables else { return }
        s.window = nil
        s.lastProbeEndedAt = now
        if let f {
            if let a = s.anchor, let ev = movement(from: a, to: f) {
                resumeRiding(f, evidence: ev, now: now)
                return
            }
            if s.anchor == nil { s.anchor = f }
            s.lastUsable = f
            // The check's own fix is the freshest position: it rides along on the paused ping
            // when it is inside and accurate enough to send (never a position from outside).
            if let b = boundary, b.contains(f), (f.acc ?? .infinity) <= t.recordMaxAccuracy,
               f.t > (s.lastInside?.t ?? 0) {
                s.lastInside = f
            }
        }
        let cur = s.probeIntervalS ?? t.pausedCheckMin
        let next = min(max(cur * 2, t.pausedCheckMin), t.pausedCheckMax)
        s.probeIntervalS = next
        s.nextWindowAt = now + Int64(next) * 1000
        let seen = f.map { "±\(Int($0.acc ?? -1)) m fix" } ?? "no good fix"
        emit(.log("GPS check: \(seen), no movement; next in \(next) s"))
        // Contract 0.3.0: a live ping after each check, so the map knows the phone is alive.
        sendPing(now)
    }

    private mutating func resumeRiding(_ f: Fix, evidence: Movement, now: Int64) {
        guard let t = tunables, let b = boundary else { return }
        let prev = s.state
        s.state = .riding
        s.window = nil
        s.nextWindowAt = nil
        s.probeIntervalS = nil
        s.lastProbeEndedAt = nil
        s.lastMovementAt = now
        s.anchor = f
        s.lastUsable = f
        s.note = TransitionNote(kind: .moved, t: now, meters: evidence.meters, speed: evidence.speed)
        emit(.transition(from: prev, to: .riding, note: s.note!))
        emit(.event(stateEvent(t: now)))
        if b.contains(f) && (f.acc ?? .infinity) <= t.recordMaxAccuracy { record(f) }
        sendPing(now)
        if sampling { s.nextWindowAt = now + effectiveIntervalMs - Mechanics.sampleLeadMs }
    }

    /// The movement rule, shared by Riding (stillness timer) and Paused (GPS checks).
    func movement(from a: Fix, to f: Fix) -> Movement? {
        guard let t = tunables else { return nil }
        let d = Geo.distance(a, f)
        let threshold = max(t.moveRadius, (a.acc ?? 0) + (f.acc ?? 0))
        if d > threshold { return Movement(meters: d, speed: nil) }
        if let v = f.spd, v >= t.moveSpeed, let va = f.spdAcc, va >= 0, va <= v / 2,
           (f.acc ?? .infinity) <= t.goodFixAccuracy {
            return Movement(meters: d, speed: v)
        }
        return nil
    }

    // MARK: - Stopped

    private mutating func dayOverCheck(_ now: Int64) -> Bool {
        guard let d = s.dayOverAt, now >= d else { return false }
        enterStopped(.dayOver, now: now, at: d)
        return true
    }

    private mutating func enterStopped(_ r: StopReason, now: Int64, at: Int64, meters: Double? = nil) {
        let prev = s.state
        s.state = .stopped
        s.stopReason = r
        s.window = nil
        s.nextWindowAt = nil
        s.probeIntervalS = nil
        s.pingPending = false
        s.fault = nil  // a stopped tracker is not "unable to record"
        let kind: TransitionNote.Kind
        switch r {
        case .boundary: kind = .boundary
        case .dayOver: kind = .dayOver
        case .user: kind = .userStop
        case .lowBattery: kind = .lowBattery
        }
        s.note = TransitionNote(kind: kind, t: at, meters: meters)
        emit(.transition(from: prev, to: .stopped, note: s.note!))
        emit(.event(stateEvent(t: at)))
        sendPing(now)
        if r != .user { emit(.notifyStop(r, at: at)) }
    }

    // MARK: - Helpers

    func lowPower(for b: BatteryReading?) -> Bool {
        guard let t = tunables, let b, !b.charging, let lvl = b.level else { return false }
        return lvl <= t.batteryLowPct
    }

    private mutating func openWindow(_ p: GPSWindow.Purpose, now: Int64) {
        guard let t = tunables else { return }
        s.window = GPSWindow(purpose: p, openedAt: now, deadline: now + Int64(t.gpsWindow) * 1000, best: nil)
        s.nextWindowAt = nil
    }

    private mutating func record(_ f: Fix) {
        if let last = s.lastRecordedT, f.t <= last { return }
        s.lastRecordedT = f.t
        s.lastInside = f
        emit(.record(f))
    }

    private mutating func maybePing(_ now: Int64) {
        guard s.state == .riding, let t = tunables else { return }
        let due = s.lastPingAt.map { now - $0 >= Int64(t.liveIntervalS) * 1000 } ?? true
        if due || s.pingPending { sendPing(now) }
    }

    private mutating func sendPing(_ now: Int64) {
        let p = makePing(now: now)
        if p.state == .riding && p.fix == nil {
            // Owed until the first inside fix. Counts as an attempt so the timer never spins on it.
            s.pingPending = true
            s.lastPingAt = now
            return
        }
        s.pingPending = false
        s.lastPingAt = now
        emit(.ping(p))
    }

    private func makePing(now: Int64) -> LivePing {
        var fix: Point?
        if let li = s.lastInside {
            if s.state == .riding {
                fix = li.point
            } else if let t = tunables, now - li.t <= Int64(t.staleAfterS) * 1000 {
                fix = li.point
            }
        }
        return LivePing(t: now, batt: min(100, max(0, s.battery?.level ?? 100)),
                        state: s.state == .off ? .stopped : s.state,
                        reason: s.state == .stopped ? s.stopReason : nil,
                        lowPower: s.lowPower, fault: s.fault, resortId: s.sessionResort?.resort.id, fix: fix)
    }

    private func stateEvent(t: Int64, fault: TrackerFault? = nil) -> EventIn {
        EventIn(id: makeID(), t: t, type: "state", airtimeMs: nil, state: s.state,
                reason: s.state == .stopped ? s.stopReason : nil, lowPower: s.lowPower, fault: fault,
                resortId: s.sessionResort?.resort.id)
    }

    /// A jump event for this session (contract `jump`: `t` is takeoff).
    func jumpEvent(takeoff: Int64, airtimeMs: Int) -> EventIn {
        EventIn(id: makeID(), t: takeoff, type: "jump", airtimeMs: airtimeMs, resortId: s.sessionResort?.resort.id)
    }

    private mutating func emit(_ o: TrackerOutput) { outbox.append(o) }

    /// If the phone's clock jumped backwards, shift the timers with it so nothing stalls for hours.
    private mutating func sanitizeClock(_ now: Int64) {
        defer { s.lastSeenNow = now }
        guard let last = s.lastSeenNow, now < last - Mechanics.clockJumpMs else { return }
        let shift = last - now
        func back(_ v: Int64?) -> Int64? { v.map { $0 - shift } }
        s.lastMovementAt = back(s.lastMovementAt)
        s.lastPingAt = back(s.lastPingAt)
        s.nextWindowAt = back(s.nextWindowAt)
        s.lastProbeEndedAt = back(s.lastProbeEndedAt)
        if var w = s.window {
            w.openedAt -= shift
            w.deadline -= shift
            s.window = w
        }
        s.outsideSince = nil
        s.lastFixT = nil
        s.lastRecordedT = nil
        emit(.log("Phone clock went back \(shift / 1000) s; timers moved with it"))
    }
}
