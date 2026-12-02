import Foundation

/// Finds jumps in accelerometer samples. In the air the phone feels almost no force (free fall),
/// so the size of the acceleration drops from about 1 g to near 0 g between takeoff and landing.
/// Fed at about 50 Hz while Riding. Samples never leave the phone; only the jump does (contract
/// `jump` event: `t` is takeoff, `airtime_ms` the time in the air).
///
/// All thresholds come from the server (`jump_min_airtime_ms`, and since contract 0.3.3
/// `jump_freefall_g`, `jump_contact_g`, `jump_max_airtime_ms`), so the test day can retune them.
/// Jumps only count while Riding and moving at least `move_speed_mps` (see `whileMoving`).
struct JumpDetector {
    struct Settings: Equatable {
        var minAirtimeMs: Int
        /// Below this (smoothed) the phone is in free fall.
        var freefallG: Double
        /// Back above this for `blipMs` means the rider is on the snow again.
        var contactG: Double
        /// Longer than this is not a jump (a dropped phone, a sensor glitch).
        var maxAirtimeMs: Int

        static let defaults = Settings(minAirtimeMs: 250, freefallG: TunableDefaults.jumpFreefallG,
                                       contactG: TunableDefaults.jumpContactG, maxAirtimeMs: TunableDefaults.jumpMaxAirtimeMs)
    }

    struct Sample: Equatable {
        /// UTC milliseconds.
        var t: Int64
        /// Size of the measured acceleration in g: about 1 at rest or riding, near 0 in the air.
        var g: Double
    }

    struct Jump: Equatable {
        var takeoff: Int64
        var airtimeMs: Int
    }

    /// Spikes above `contactG` shorter than this inside one flight (a knee knocking the pocket)
    /// don't end it. The contract fixes it at 60 ms.
    static let blipMs: Int64 = 60
    /// Samples further apart than this mean updates stopped for a while: start over.
    static let maxGapMs: Int64 = 250
    /// The speed that says "moving" must come from a fix at most this old (longer when fixes are
    /// spaced out to save battery).
    static let speedFreshMs: Int64 = 15_000

    var settings: Settings
    var minAirtimeMs: Int {
        get { settings.minAirtimeMs }
        set { settings.minAirtimeMs = max(1, newValue) }
    }

    private var recent: [Double] = []
    private var lastT: Int64?
    private var takeoff: Int64?
    private var aboveSince: Int64?
    /// After a flight that was too long, wait for solid contact before looking again.
    private var needContact = false

    init(settings: Settings) {
        self.settings = settings
    }

    init(minAirtimeMs: Int) {
        var s = Settings.defaults
        s.minAirtimeMs = max(1, minAirtimeMs)
        settings = s
    }

    /// Contract 0.3.3: a jump counts only while moving at least `move_speed_mps`, judged by the
    /// latest fix's speed, which must be recent (`fixIntervalMs`: the current spacing of fixes).
    static func whileMoving(speed: Double?, speedAt: Int64?, now: Int64, moveSpeed: Double, fixIntervalMs: Int64) -> Bool {
        guard let speed, let speedAt, speed >= 0 else { return false }
        let fresh = max(speedFreshMs, 2 * fixIntervalMs)
        return now - speedAt <= fresh && speed >= moveSpeed
    }

    mutating func reset() {
        recent.removeAll()
        lastT = nil
        takeoff = nil
        aboveSince = nil
        needContact = false
    }

    /// Feed one sample; returns a jump when one just ended.
    mutating func add(_ s: Sample) -> Jump? {
        if let last = lastT, s.t - last > JumpDetector.maxGapMs || s.t < last {
            reset()
        }
        let previous = lastT
        lastT = s.t
        // A 3-sample average (60 ms at 50 Hz) keeps single noisy readings from deciding anything.
        recent.append(s.g)
        if recent.count > 3 { recent.removeFirst() }
        let g = recent.reduce(0, +) / Double(recent.count)

        guard let start = takeoff else {
            if g >= settings.contactG { needContact = false }
            if !needContact && recent.count == 3 && g < settings.freefallG {
                // The average lags by about a sample: the takeoff was one sample earlier.
                takeoff = previous ?? s.t
                aboveSince = nil
            }
            return nil
        }

        if s.t - start > Int64(settings.maxAirtimeMs) + JumpDetector.blipMs {
            // Far too long in "free fall" to be a jump.
            takeoff = nil
            aboveSince = nil
            needContact = true
            return nil
        }
        if g < settings.contactG {
            aboveSince = nil
            return nil
        }
        let since = aboveSince ?? s.t
        aboveSince = since
        guard s.t - since >= JumpDetector.blipMs else { return nil }
        // Landed when the force came back.
        takeoff = nil
        aboveSince = nil
        let airtime = Int(since - start)
        guard airtime >= settings.minAirtimeMs, airtime <= settings.maxAirtimeMs else { return nil }
        return Jump(takeoff: start, airtimeMs: airtime)
    }
}
