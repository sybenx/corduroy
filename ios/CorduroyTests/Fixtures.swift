import Foundation
import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// A made-up resort in the middle of the North Pacific: a 2 km square with a 500 m buffer.
enum TestResort {
    static let centerLat = 30.0
    static let centerLon = -140.0
    static let halfSizeM = 1000.0
    static let bufferM = 500.0
    static let mPerDegLat = Geo.earthRadiusM * .pi / 180
    static var mPerDegLon: Double { mPerDegLat * cos(centerLat * .pi / 180) }

    static func coord(north: Double, east: Double) -> (lat: Double, lon: Double) {
        (centerLat + north / mPerDegLat, centerLon + east / mPerDegLon)
    }

    static var boundary: GeoJsonPolygon { square(north: 0, east: 0, half: halfSizeM) }

    /// A square boundary centered `north`/`east` meters from Test Peak's center.
    static func square(north: Double, east: Double, half: Double) -> GeoJsonPolygon {
        let ring = [(-1.0, -1.0), (-1.0, 1.0), (1.0, 1.0), (1.0, -1.0), (-1.0, -1.0)].map { n, e -> [Double] in
            let c = coord(north: north + n * half, east: east + e * half)
            return [c.lon, c.lat]
        }
        return GeoJsonPolygon(type: "Polygon", polygons: [[ring]])
    }

    static let resortID = "33333333-3333-4333-8333-333333333333"

    static func resort(id: String = resortID, name: String = "Test Peak", liftsClose: String = "16:00",
                       timezone: String = "America/Denver") -> ResortSummary {
        ResortSummary(id: id, name: name, timezone: timezone, liftsClose: liftsClose, bufferM: bufferM,
                      packageVersion: "test-1")
    }

    static func trackerResort(_ r: ResortSummary = resort(), boundary b: GeoJsonPolygon = boundary) -> TrackerResort {
        TrackerResort(resort: r, boundary: b)
    }

    /// Another resort with a map, 20 km north of Test Peak, closing at 15:00.
    static let farID = "55555555-5555-4555-8555-555555555555"
    static var farResort: TrackerResort {
        trackerResort(resort(id: farID, name: "Far Peak", liftsClose: "15:00"), boundary: square(north: 20_000, east: 0, half: 1000))
    }

    static func tunables(fixIntervalMs: Int = 1000, pauseAfterStillS: Int = 120, outsideStopS: Int = 300,
                         outsideMinAccuracyM: Double = 50, dayOverAfterMin: Int = 90, liveIntervalS: Int = 45,
                         staleAfterS: Int = 180, batteryLowPct: Int = 20, batteryLowFixIntervalMs: Int = 30000,
                         batteryStopPct: Int = 10) -> Tunables {
        Tunables(fixIntervalMs: fixIntervalMs, pauseAfterStillS: pauseAfterStillS, outsideStopS: outsideStopS,
                 outsideMinAccuracyM: outsideMinAccuracyM, dayOverAfterMin: dayOverAfterMin,
                 liveIntervalS: liveIntervalS, staleAfterS: staleAfterS, batteryLowPct: batteryLowPct,
                 batteryLowFixIntervalMs: batteryLowFixIntervalMs, batteryStopPct: batteryStopPct,
                 jumpMinAirtimeMs: 250, batchMaxPoints: 3600, maxChunkBytes: 8_388_608)
    }

    /// The trip the server built from ride days (informational for the tracker since 0.5.0).
    static func trip(start: String = "2026-12-07", end: String = "2026-12-08") -> Trip {
        Trip(id: "11111111-1111-4111-8111-111111111111", groupId: "22222222-2222-4222-8222-222222222222",
             resort: resort(), startDate: start, endDate: end, days: [start, end], status: "current")
    }

    static func config(tunables: Tunables = tunables(), resorts: [TrackerResort] = [trackerResort()],
                       trip: Trip? = nil) -> TrackerConfig {
        TrackerConfig(riderId: "44444444-4444-4444-8444-444444444444", serverTime: 0, resorts: resorts,
                      trip: trip, tunables: tunables)
    }
}

/// UTC ms for a wall-clock time in a zone.
func ms(_ y: Int, _ mo: Int, _ d: Int, _ h: Int, _ mi: Int, _ s: Int = 0, tz: String = "America/Denver") -> Int64 {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = TimeZone(identifier: tz)!
    let date = c.date(from: DateComponents(year: y, month: mo, day: d, hour: h, minute: mi, second: s))!
    return Int64((date.timeIntervalSince1970 * 1000).rounded())
}

/// Drives a TrackerMachine with a fake clock and collects what it asks for.
final class Harness {
    var m: TrackerMachine
    var now: Int64
    var out: [TrackerOutput] = []
    private var ids = 0

    /// Default clock: 2026-12-08 09:00 at the resort (lifts close 16:00).
    init(config: TrackerConfig? = TestResort.config(), now: Int64 = ms(2026, 12, 8, 9, 0),
         state: MachineState = MachineState()) {
        self.now = now
        m = TrackerMachine(state: state, config: config)
        m.phoneZone = TimeZone(identifier: "America/Denver")!
        m.makeID = { [unowned self] in
            self.ids += 1
            return String(format: "00000000-0000-4000-8000-%012d", self.ids)
        }
    }

    func advance(_ seconds: Double) { now += Int64((seconds * 1000).rounded()) }

    func fix(north: Double = 0, east: Double = 0, acc: Double? = 5, spd: Double? = nil, spdAcc: Double? = nil,
             ageS: Double = 0, alt: Double? = 2500, p: Double? = 750) -> Fix {
        let c = TestResort.coord(north: north, east: east)
        return Fix(t: now - Int64(ageS * 1000), lat: c.lat, lon: c.lon, alt: alt, p: p,
                   spd: spd, acc: acc, spdAcc: spdAcc)
    }

    @discardableResult
    func start(north: Double = 0, east: Double = 0, acc: Double = 5) -> StartRefusal? {
        let r = m.start(fix: fix(north: north, east: east, acc: acc), now: now)
        collect()
        return r
    }

    func feed(_ f: Fix) {
        m.fix(f, now: now)
        collect()
    }

    func feedHere(north: Double = 0, east: Double = 0, acc: Double? = 5, spd: Double? = nil, spdAcc: Double? = nil,
                  alt: Double? = 2500, p: Double? = 750) {
        feed(fix(north: north, east: east, acc: acc, spd: spd, spdAcc: spdAcc, alt: alt, p: p))
    }

    /// START with no fix in time (the app's fix wait ran out).
    @discardableResult
    func startWithoutFix() -> StartRefusal? {
        let r = m.start(fix: nil, now: now)
        collect()
        return r
    }

    /// START 5 km east of Test Peak's edge: Waiting.
    func startWaiting() {
        XCTAssertNil(start(east: 6000))
        XCTAssertEqual(m.state, .waiting)
    }

    /// Waiting until the next check opens, then a good fix at the given place (arrives when inside).
    func checkAt(north: Double = 0, east: Double = 0, acc: Double = 5, alt: Double? = 2500, p: Double? = 750) {
        var guardSeconds = 0
        while m.s.window == nil && m.state == .waiting && guardSeconds < 100_000 {
            advance(1)
            tick()
            guardSeconds += 1
        }
        advance(3)
        feedHere(north: north, east: east, acc: acc, alt: alt, p: p)
    }

    func tick() {
        m.tick(now: now)
        collect()
    }

    func cue(_ c: TrackerMachine.Cue) {
        m.cue(c, now: now)
        collect()
    }

    func battery(_ level: Int?, charging: Bool = false) {
        m.battery(BatteryReading(level: level, charging: charging), now: now)
        collect()
    }

    func stop() {
        m.stop(now: now)
        collect()
    }

    func collect() { out += m.drain() }

    func clear() { out.removeAll() }

    /// Runs `seconds` of 1 Hz life: each second advances the clock, ticks, and (when `place` returns a
    /// position and the GPS would be delivering) feeds a fix there.
    func run(seconds: Int, onlyWhenGPSHigh: Bool = false, acc: Double = 5,
             place: (Int) -> (north: Double, east: Double)? = { _ in (0, 0) }) {
        for i in 1...max(1, seconds) {
            advance(1)
            tick()
            if !m.isTracking { return }
            if onlyWhenGPSHigh && m.gpsMode != .high { continue }
            if let p = place(i) { feedHere(north: p.north, east: p.east, acc: acc) }
            if !m.isTracking { return }
        }
    }

    var records: [Fix] { out.compactMap { if case .record(let f) = $0 { return f } else { return nil } } }
    var pings: [LivePing] { out.compactMap { if case .ping(let p) = $0 { return p } else { return nil } } }
    var events: [EventIn] { out.compactMap { if case .event(let e) = $0 { return e } else { return nil } } }
    var notifies: [StopReason] { out.compactMap { if case .notifyStop(let r, _) = $0 { return r } else { return nil } } }
    var transitions: [(TrackerState, TrackerState, TransitionNote)] {
        out.compactMap { if case .transition(let a, let b, let n) = $0 { return (a, b, n) } else { return nil } }
    }

    /// START at the center, then still fixes at 1 Hz until it pauses (exactly `pause_after_still_s` later).
    func startAndPause() {
        XCTAssertNil(start())
        for _ in 0..<600 {
            advance(1)
            tick()
            if m.state == .paused { break }
            feedHere()
            if m.state == .paused { break }
        }
        XCTAssertEqual(m.state, .paused)
    }
}
