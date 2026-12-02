import Foundation

/// Finds jumps in accelerometer samples. In the air the phone feels almost no force (free fall),
/// so the size of the acceleration drops from about 1 g to near 0 g between takeoff and landing.
/// Fed at about 50 Hz while Riding. Samples never leave the phone; only the jump does (contract
/// `jump` event: `t` is takeoff, `airtime_ms` the time in the air).
///
/// Only `jump_min_airtime_ms` comes from the server. The thresholds below are starting values for
/// the test day (see CONTRACT-REQUESTS.md).
struct JumpDetector {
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

    /// Below this (smoothed) the phone is in free fall.
    static let freeFallG = 0.35
    /// Back above this means the rider is on the snow again.
    static let contactG = 0.6
    /// Spikes above `contactG` shorter than this inside one flight (a knee knocking the pocket)
    /// don't end it.
    static let blipMs: Int64 = 60
    /// Longer than this is not a jump (a dropped phone, a sensor glitch).
    static let maxAirtimeMs = 4000
    /// Samples further apart than this mean updates stopped for a while: start over.
    static let maxGapMs: Int64 = 250

    var minAirtimeMs: Int

    private var recent: [Double] = []
    private var lastT: Int64?
    private var takeoff: Int64?
    private var aboveSince: Int64?
    /// After a flight that was too long, wait for solid contact before looking again.
    private var needContact = false

    init(minAirtimeMs: Int) {
        self.minAirtimeMs = max(1, minAirtimeMs)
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
            if g >= JumpDetector.contactG { needContact = false }
            if !needContact && recent.count == 3 && g < JumpDetector.freeFallG {
                // The average lags by about a sample: the takeoff was one sample earlier.
                takeoff = previous ?? s.t
                aboveSince = nil
            }
            return nil
        }

        if s.t - start > Int64(JumpDetector.maxAirtimeMs) + JumpDetector.blipMs {
            // Far too long in "free fall" to be a jump.
            takeoff = nil
            aboveSince = nil
            needContact = true
            return nil
        }
        if g < JumpDetector.contactG {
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
        guard airtime >= minAirtimeMs, airtime <= JumpDetector.maxAirtimeMs else { return nil }
        return Jump(takeoff: start, airtimeMs: airtime)
    }
}
