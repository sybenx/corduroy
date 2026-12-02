import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

final class JumpDetectorTests: XCTestCase {
    /// 50 Hz samples from a list of (milliseconds, g) stretches, with steady pseudo-random noise.
    private struct Signal {
        var t: Int64 = 1_700_000_000_000
        var samples: [JumpDetector.Sample] = []
        var seed: UInt64 = 42

        mutating func noise(_ amp: Double) -> Double {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            let u = Double(seed >> 11) / Double(1 << 53)  // 0..<1
            return (u * 2 - 1) * amp
        }

        mutating func add(_ ms: Int, g: Double, noise amp: Double = 0) {
            for _ in 0..<(ms / 20) {
                samples.append(.init(t: t, g: max(0, g + noise(amp))))
                t += 20
            }
        }
    }

    private func run(_ s: Signal, min: Int = 250) -> [JumpDetector.Jump] {
        var d = JumpDetector(minAirtimeMs: min)
        return s.samples.compactMap { d.add($0) }
    }

    func testRidingBumpsAreNotJumps() {
        var s = Signal()
        // Carving and chatter: 1 g with plenty of noise, plus a mogul that unweights to 0.5 g.
        s.add(10_000, g: 1.0, noise: 0.45)
        s.add(300, g: 0.5, noise: 0.1)
        s.add(5_000, g: 1.0, noise: 0.45)
        XCTAssertEqual(run(s), [])
    }

    func testAJumpReportsTakeoffAndAirtime() {
        var s = Signal()
        s.add(2_000, g: 1.0, noise: 0.3)
        let takeoff = s.t
        s.add(600, g: 0.05, noise: 0.05)
        s.add(100, g: 3.0, noise: 0.5)  // landing
        s.add(2_000, g: 1.0, noise: 0.3)
        let jumps = run(s)
        XCTAssertEqual(jumps.count, 1)
        guard let j = jumps.first else { return }
        XCTAssertEqual(Double(j.takeoff), Double(takeoff), accuracy: 40)
        XCTAssertEqual(Double(j.airtimeMs), 600, accuracy: 60)
    }

    func testSoftLandingStillCounts() {
        var s = Signal()
        s.add(1_000, g: 1.0)
        s.add(400, g: 0.1)
        s.add(1_000, g: 1.0)
        let jumps = run(s)
        XCTAssertEqual(jumps.count, 1)
        XCTAssertEqual(Double(jumps.first?.airtimeMs ?? 0), 400, accuracy: 60)
    }

    func testShortHopUnderTheMinimumIsIgnored() {
        var s = Signal()
        s.add(1_000, g: 1.0)
        s.add(160, g: 0.05)
        s.add(1_000, g: 1.0)
        XCTAssertEqual(run(s), [])
        // The minimum comes from the server: a lower one counts it.
        XCTAssertEqual(run(s, min: 100).count, 1)
    }

    func testABriefKnockInTheAirDoesNotSplitTheJump() {
        var s = Signal()
        s.add(1_000, g: 1.0)
        s.add(300, g: 0.05)
        s.add(40, g: 1.2)  // the phone knocks the leg mid-air
        s.add(300, g: 0.05)
        s.add(1_000, g: 1.0)
        let jumps = run(s)
        XCTAssertEqual(jumps.count, 1)
        XCTAssertEqual(Double(jumps.first?.airtimeMs ?? 0), 640, accuracy: 60)
    }

    func testTwoJumpsInARow() {
        var s = Signal()
        s.add(1_000, g: 1.0)
        s.add(500, g: 0.05)
        s.add(800, g: 1.5)
        s.add(300, g: 0.05)
        s.add(1_000, g: 1.0)
        let jumps = run(s)
        XCTAssertEqual(jumps.count, 2)
        XCTAssertEqual(Double(jumps.first?.airtimeMs ?? 0), 500, accuracy: 60)
        XCTAssertEqual(Double(jumps.last?.airtimeMs ?? 0), 300, accuracy: 60)
    }

    func testLongFreeFallIsNotAJumpAndDoesNotTriggerAnother() {
        var s = Signal()
        s.add(1_000, g: 1.0)
        s.add(6_000, g: 0.02)  // way past the longest jump
        s.add(1_000, g: 1.0)
        XCTAssertEqual(run(s), [])
    }

    func testAGapInSamplesStartsOver() {
        var s = Signal()
        s.add(1_000, g: 1.0)
        s.add(200, g: 0.05)
        s.t += 2_000  // updates stopped for 2 s mid-flight
        s.add(200, g: 0.05)
        s.add(1_000, g: 1.0)
        XCTAssertEqual(run(s), [], "a flight is never stitched across missing samples")
    }
}
