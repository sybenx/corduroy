import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// Waiting (contract 0.8.0), the drive-by rule and Start anyway (0.8.1), with a fake clock.
final class WaitingTests: XCTestCase {

    private var twoResorts: TrackerConfig { TestResort.config(resorts: [TestResort.trackerResort(), TestResort.farResort]) }

    /// Air pressure (hPa) at a standard-atmosphere altitude: the inverse of `pressureAltitude`.
    private func hPa(_ altM: Double) -> Double { 1013.25 * pow(1 - altM / 44_330.77, 1 / 0.190263) }

    // MARK: - Checks

    func testWaitingChecksOnScheduleAndPingsAfterEach() {
        let h = Harness()
        h.startWaiting()
        h.clear()
        h.advance(299); h.tick()
        XCTAssertNil(h.m.s.window)
        XCTAssertEqual(h.m.gpsMode, .keepAlive)
        h.advance(1); h.tick()
        XCTAssertEqual(h.m.s.window?.purpose, .check, "a check every waiting_check_s")
        XCTAssertEqual(h.m.gpsMode, .high)
        XCTAssertTrue(h.pings.isEmpty, "the ping comes after the check")
        h.advance(4); h.feedHere(east: 6000)
        XCTAssertNil(h.m.s.window, "a good fix ends the check early")
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertEqual(h.pings.count, 1)
        XCTAssertEqual(h.pings.first?.state, .waiting)
        XCTAssertNil(h.pings.first?.fix)
        XCTAssertNil(h.pings.first?.resortId)
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 300_000)
        XCTAssertTrue(h.events.isEmpty, "Waiting goes by live ping only")
        XCTAssertTrue(h.records.isEmpty, "nothing is recorded while waiting")

        // An hour in a car with poor GPS: every check runs its full window, then waits again.
        h.clear()
        var highSeconds = 0
        for _ in 0..<3600 {
            h.advance(1)
            h.tick()
            if h.m.gpsMode == .high {
                highSeconds += 1
                h.feedHere(east: 6000, acc: 65)
            }
        }
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertEqual(h.pings.count, 10, accuracy: 1, "one ping per check, a check every 300 s plus its 30 s window")
        XCTAssertLessThanOrEqual(highSeconds, 11 * 31, "GPS only during checks")
        XCTAssertTrue(h.pings.allSatisfy { $0.state == .waiting && $0.fix == nil && $0.resortId == nil })
        XCTAssertTrue(h.events.isEmpty)
    }

    func testWaitingCheckInsideAResortGoesRiding() {
        let h = Harness()
        h.startWaiting()
        h.clear()
        h.checkAt()
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.m.s.sessionResort?.resort.id, TestResort.resortID, "the resort reached becomes the session resort")
        XCTAssertTrue(h.m.s.fromWaiting)
        XCTAssertEqual(h.m.s.sessionStart, h.now, "recording begins on arrival")
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 17, 30))
        XCTAssertEqual(h.transitions.last?.0, .waiting)
        XCTAssertEqual(h.transitions.last?.1, .riding)
        XCTAssertEqual(h.transitions.last?.2.kind, .arrived)
        XCTAssertEqual(h.events.map(\.state), [.riding])
        XCTAssertEqual(h.events.first?.resortId, TestResort.resortID)
        XCTAssertEqual(h.records.count, 1)
        XCTAssertEqual(h.pings.last?.state, .riding)
        XCTAssertNotNil(h.pings.last?.fix)
        XCTAssertEqual(h.pings.last?.resortId, TestResort.resortID)
        XCTAssertEqual(h.m.gpsMode, .high, "full-rate GPS from here")
        h.run(seconds: 10) { i in (Double(i) * 5, 0) }
        XCTAssertEqual(h.records.count, 11)
    }

    func testWaitingArrivesAtWhicheverResortItReaches() {
        let h = Harness(config: twoResorts)
        XCTAssertNil(h.start(north: 10_000))
        XCTAssertEqual(h.m.state, .waiting)
        h.checkAt(north: 20_000)
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.m.s.sessionResort?.resort.name, "Far Peak")
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 16, 30))
        XCTAssertFalse(h.m.boundary!.contains(h.fix(north: 0)), "Far Peak's boundary rules the session")
    }

    func testRoughFixInsideDoesNotArrive() {
        // Rough: worse than outside_min_accuracy_m (50 m).
        let h = Harness()
        h.startWaiting()
        h.clear()
        while h.m.s.window == nil { h.advance(1); h.tick() }
        h.advance(3); h.feedHere(acc: 60)
        XCTAssertEqual(h.m.state, .waiting, "only a good fix counts")
        XCTAssertNotNil(h.m.s.window, "the check goes on looking for one")
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertNil(h.m.s.window)
        XCTAssertEqual(h.pings.count, 1)
        h.checkAt()
        XCTAssertEqual(h.m.state, .riding, "the next check with a good fix arrives")
    }

    func testGoodFixBetweenChecksArrives() {
        // The phone's own coarse location sometimes comes from GPS: a good fix inside is an arrival.
        let h = Harness()
        h.startWaiting()
        h.clear()
        h.advance(60); h.feedHere(acc: 10)
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.transitions.last?.2.kind, .arrived)
    }

    func testFixesUpToOutsideMinAccuracyArrive() {
        // 0.8.5: a good fix is one no worse than outside_min_accuracy_m (50 m); good_fix_accuracy_m
        // (20 m) only ends a check early. In a gondola cabin or a lodge nothing gets sharper than 40 m.
        let check = Harness()
        check.startWaiting()
        while check.m.s.window == nil { check.advance(1); check.tick() }
        for _ in 0..<29 {
            check.advance(1); check.feedHere(acc: 40)
        }
        XCTAssertEqual(check.m.state, .waiting, "a 40 m fix does not end the check early")
        XCTAssertNotNil(check.m.s.window)
        check.advance(1); check.tick()
        XCTAssertEqual(check.m.state, .riding, "the check's best fix, 40 m inside, arrives at its deadline")
        XCTAssertEqual(check.transitions.last?.2.kind, .arrived)
        XCTAssertTrue(check.m.s.fromWaiting)
        XCTAssertEqual(check.records.count, 1, "and is recorded")

        let between = Harness()
        between.startWaiting()
        between.advance(60); between.feedHere(acc: 45)
        XCTAssertEqual(between.m.state, .riding, "a 45 m fix between checks arrives too")
        XCTAssertNotNil(between.pings.last?.fix)

        let edge = Harness()
        edge.startWaiting()
        edge.advance(60); edge.feedHere(acc: 50)
        XCTAssertEqual(edge.m.state, .riding, "no worse than 50 m")
        let rough = Harness()
        rough.startWaiting()
        rough.advance(200); rough.feedHere(acc: 51)
        XCTAssertEqual(rough.m.state, .waiting, "51 m is rough: it only brings a check forward")
        XCTAssertEqual(rough.m.s.window?.purpose, .check)
    }

    func testRoughFixNearAResortBringsTheCheckForward() {
        let h = Harness()
        h.startWaiting()
        let started = h.now
        h.clear()
        // 50 m past the buffer, good to 80 m: could be inside. Too soon after START's look for another.
        h.advance(60); h.feedHere(east: 1550, acc: 80)
        XCTAssertNil(h.m.s.window)
        XCTAssertEqual(h.m.s.nextWindowAt, started + 150_000, "at most one extra check per half interval")
        h.advance(1); h.feedHere(east: 1550, acc: 80)
        XCTAssertEqual(h.m.s.nextWindowAt, started + 150_000, "still near: asks nothing more")
        h.now = started + 150_000; h.tick()
        XCTAssertEqual(h.m.s.window?.purpose, .check)
        h.advance(3); h.feedHere(east: 1400)
        XCTAssertEqual(h.m.state, .riding)

        let later = Harness()
        later.startWaiting()
        later.advance(200); later.feedHere(east: 1550, acc: 80)
        XCTAssertEqual(later.m.s.window?.purpose, .check, "long enough after the last look: checks right away")
        let far = Harness()
        far.startWaiting()
        far.advance(200); far.feedHere(east: 1550, acc: 300)
        XCTAssertNil(far.m.s.window, "a fix worse than record_max_accuracy_m says nothing")
    }

    func testResortAreaCueChecks() {
        let h = Harness()
        h.startWaiting()
        h.advance(200); h.cue(.resortArea)
        XCTAssertEqual(h.m.s.window?.purpose, .check)
        h.advance(3); h.feedHere()
        XCTAssertEqual(h.m.state, .riding)
    }

    func testWaitingIgnoresMotionAndOtherCues() {
        let h = Harness()
        h.startWaiting()
        h.clear()
        h.advance(200)
        h.cue(.motion); h.cue(.significantChange); h.cue(.regionExit)
        XCTAssertNil(h.m.s.window)
        XCTAssertTrue(h.out.isEmpty)
    }

    func testStartWhileWaitingIsAlreadyOn() {
        let h = Harness()
        h.startWaiting()
        XCTAssertEqual(h.start(), .alreadyTracking)
    }

    func testStartWithoutAFixChecksRightAway() {
        // Slow GPS at the lift: no fix within start_fix_timeout_s. The first check runs now, not a
        // full waiting_check_s later, so the first run isn't missed.
        let h = Harness()
        XCTAssertNil(h.startWithoutFix())
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertEqual(h.m.s.window?.purpose, .check)
        XCTAssertEqual(h.m.gpsMode, .high)
        XCTAssertEqual(h.pings.map(\.state), [.waiting], "the usual ping on entering Waiting")
        h.advance(12); h.feedHere()
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.transitions.last?.2.kind, .arrived)

        // Still nothing: after that check, the usual gap and the ping after it.
        let slow = Harness()
        slow.startWithoutFix()
        slow.clear()
        slow.advance(30); slow.tick()
        XCTAssertNil(slow.m.s.window)
        XCTAssertEqual(slow.m.s.nextWindowAt, slow.now + 300_000)
        XCTAssertEqual(slow.pings.map(\.state), [.waiting])

        // A fix clearly outside every resort keeps the full gap.
        let away = Harness()
        away.startWaiting()
        XCTAssertNil(away.m.s.window)
        XCTAssertEqual(away.m.s.nextWindowAt, away.now + 300_000)
    }

    // MARK: - How Waiting ends

    func testCancelWhileWaiting() {
        let h = Harness()
        h.startWaiting()
        h.clear()
        h.advance(30); h.stop()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .user)
        XCTAssertTrue(h.events.isEmpty, "Waiting ends by ping only")
        XCTAssertEqual(h.pings.map(\.state), [.stopped])
        XCTAssertEqual(h.pings.first?.reason, .user)
        XCTAssertNil(h.pings.first?.resortId)
        XCTAssertNil(h.pings.first?.fix)
        XCTAssertTrue(h.notifies.isEmpty)
        XCTAssertEqual(h.m.gpsMode, .off)
        XCTAssertNil(h.m.nextWake(now: h.now))
    }

    func testWaitingEndsOnceEveryResortsDayIsOver() {
        let h = Harness(config: twoResorts)
        XCTAssertNil(h.start(north: 10_000))
        h.clear()
        h.now = ms(2026, 12, 8, 16, 31); h.tick()
        XCTAssertEqual(h.m.state, .waiting, "Far Peak's day is over, Test Peak's is not")
        h.now = ms(2026, 12, 8, 17, 30); h.tick()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .dayOver)
        XCTAssertEqual(h.m.s.note?.t, ms(2026, 12, 8, 17, 30))
        XCTAssertEqual(h.notifies, [.dayOver])
        XCTAssertTrue(h.events.isEmpty)
        XCTAssertEqual(h.pings.last?.state, .stopped)
        XCTAssertEqual(h.pings.last?.reason, .dayOver)
    }

    func testStartAtAResortWhoseDayIsOverWaitsForAnother() {
        let h = Harness(config: twoResorts, now: ms(2026, 12, 8, 16, 45))
        XCTAssertNil(h.start(north: 20_000), "inside Far Peak, whose day ended at 16:30")
        XCTAssertEqual(h.m.state, .waiting)
        h.checkAt(north: 20_000)
        XCTAssertEqual(h.m.state, .waiting, "Far Peak is closed for the day")
        h.checkAt(north: 0)
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.m.s.sessionResort?.resort.name, "Test Peak")
    }

    func testStartRefusedOnceEveryResortsDayIsOver() {
        let h = Harness(config: twoResorts, now: ms(2026, 12, 8, 17, 31))
        XCTAssertEqual(h.start(east: 6000), .dayOver(at: ms(2026, 12, 8, 17, 30)))
        XCTAssertTrue(h.out.isEmpty, "a refused START sends nothing")
        let open = Harness(config: twoResorts, now: ms(2026, 12, 8, 16, 45))
        XCTAssertNil(open.start(east: 6000))
        XCTAssertEqual(open.m.state, .waiting)
    }

    func testLowBatteryEndsWaiting() {
        let h = Harness()
        h.startWaiting()
        h.clear()
        h.battery(11)
        XCTAssertEqual(h.m.state, .waiting)
        h.battery(10)
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .lowBattery)
        XCTAssertEqual(h.notifies, [.lowBattery])
        XCTAssertTrue(h.events.isEmpty)
        XCTAssertEqual(h.pings.last?.reason, .lowBattery)
        XCTAssertEqual(h.pings.last?.batt, 10)
    }

    func testSaverWhileWaitingGoesOnPingsOnly() {
        let h = Harness()
        h.startWaiting()
        let next = h.m.s.nextWindowAt
        h.clear()
        h.battery(19)
        XCTAssertTrue(h.m.s.lowPower)
        XCTAssertEqual(h.out.filter { $0 == .lowPowerChanged(true) }.count, 1)
        XCTAssertTrue(h.events.isEmpty)
        XCTAssertEqual(h.pings.count, 1)
        XCTAssertEqual(h.pings.first?.lowPower, true)
        XCTAssertEqual(h.pings.first?.state, .waiting)
        XCTAssertEqual(h.m.s.nextWindowAt, next, "checks keep their pace")
    }

    func testFaultWhileWaitingGoesOnPingsAndCarriesIntoTheSession() {
        let h = Harness()
        h.startWaiting()
        h.clear()
        h.m.setFault(.locationOff, now: h.now); h.collect()
        XCTAssertTrue(h.events.isEmpty)
        XCTAssertEqual(h.pings.last?.fault, .locationOff)
        XCTAssertEqual(h.m.state, .waiting, "location off doesn't end waiting")
        h.checkAt(east: 6000)
        XCTAssertEqual(h.pings.last?.fault, .locationOff, "every ping keeps it")
        h.clear()
        h.m.setFault(nil, now: h.now); h.collect()
        XCTAssertNil(h.pings.last?.fault)
        XCTAssertTrue(h.events.isEmpty)
        h.m.setFault(.backgroundRestricted, now: h.now); h.collect()
        h.checkAt()
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.m.s.fault, .backgroundRestricted, "still can't record in the background")
        XCTAssertEqual(h.pings.last?.fault, .backgroundRestricted)
    }

    // MARK: - Relaunch, wake-ups, config

    func testWaitingSurvivesARelaunchAndChecksRightAway() throws {
        let h = Harness()
        h.startWaiting()
        let saved = try JSONDecoder().decode(MachineState.self, from: JSONEncoder().encode(h.m.s))
        XCTAssertEqual(saved, h.m.s)
        let r = Harness(now: h.now + 600_000, state: saved)
        r.m.restore(now: r.now)
        r.collect()
        XCTAssertEqual(r.m.state, .waiting)
        XCTAssertEqual(r.m.s.window?.purpose, .check, "looks right away")
        XCTAssertEqual(r.m.gpsMode, .high)
        r.advance(2); r.feedHere()
        XCTAssertEqual(r.m.state, .riding)

        let late = Harness(now: ms(2026, 12, 9, 7, 0), state: saved)
        late.m.restore(now: late.now)
        late.collect()
        XCTAssertEqual(late.m.state, .stopped)
        XCTAssertEqual(late.m.s.stopReason, .dayOver)
        XCTAssertEqual(late.m.s.note?.t, ms(2026, 12, 8, 17, 30), "placed when the day ended")
        XCTAssertTrue(late.events.isEmpty)
    }

    func testWaitingNextWakeCoversChecksAndTheEnd() {
        let h = Harness()
        h.startWaiting()
        XCTAssertEqual(h.m.nextWake(now: h.now), h.now + 300_000, "the first check")
        h.advance(300); h.tick()
        XCTAssertEqual(h.m.nextWake(now: h.now), h.now + 30_000, "the check's deadline")
        let evening = Harness(now: ms(2026, 12, 8, 17, 27))
        evening.startWaiting()
        XCTAssertEqual(evening.m.nextWake(now: evening.now), ms(2026, 12, 8, 17, 30), "the end comes before the check")
    }

    func testCheckIntervalComesFromTheServer() {
        var t = TestResort.tunables()
        t.waitingCheckS = 120
        let h = Harness(config: TestResort.config(tunables: t))
        h.startWaiting()
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 120_000)
        var shorter = t
        shorter.waitingCheckS = 60
        h.m.setConfig(TestResort.config(tunables: shorter), now: h.now)
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 60_000, "a shorter interval applies at once")
    }

    func testWaitingPicksUpNewResortsFromTheServer() {
        // A fresh config while waiting (the app fetches one on launch, back on screen and back
        // online) applies at once: a resort added since START can be arrived at.
        let h = Harness()
        XCTAssertNil(h.start(north: 20_000))
        XCTAssertEqual(h.m.state, .waiting, "Far Peak isn't on the server yet")
        h.m.setConfig(twoResorts, now: h.now)
        h.checkAt(north: 20_000)
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.m.s.sessionResort?.resort.name, "Far Peak")
    }

    // MARK: - Drive-by (0.8.1)

    func testDriveByGoesBackToWaiting() {
        let h = Harness(config: twoResorts)
        h.startWaiting()
        h.checkAt()
        XCTAssertEqual(h.m.state, .riding)
        h.clear()
        // On the road north past Test Peak toward Far Peak at 25 m/s, on the flat.
        h.run(seconds: 600) { i in (Double(i) * 25, 0) }
        XCTAssertEqual(h.m.state, .waiting, "the outside rule sends a drive-by back to waiting")
        XCTAssertNil(h.m.s.window, "a drive-by keeps the full gap before its first check")
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 300_000)
        XCTAssertEqual(h.transitions.last?.0, .riding)
        XCTAssertEqual(h.transitions.last?.2.kind, .droveBy)
        XCTAssertTrue(h.notifies.isEmpty, "not a stop")
        let ev = h.events.last
        XCTAssertEqual(ev?.type, "state")
        XCTAssertEqual(ev?.state, .waiting)
        XCTAssertEqual(ev?.resortId, TestResort.resortID, "names the resort just left")
        XCTAssertNil(ev?.reason)
        XCTAssertEqual(h.pings.last?.state, .waiting)
        XCTAssertNil(h.pings.last?.resortId)
        XCTAssertNil(h.pings.last?.fix)
        XCTAssertNil(h.m.s.sessionResort, "chosen again on arrival")
        XCTAssertFalse(h.records.isEmpty)
        XCTAssertTrue(h.records.allSatisfy(TestResort.inside), "points as usual, inside only")
        // Then arriving at the resort they were driving to.
        h.checkAt(north: 20_000)
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.m.s.sessionResort?.resort.name, "Far Peak")
        XCTAssertTrue(h.m.s.fromWaiting)
    }

    func testFirstLiftRideMakesTheOutsideRuleStop() {
        let h = Harness()
        h.startWaiting()
        let base = TrackerMachine.pressureAltitude(750)
        h.checkAt()
        // Up a lift: 0.5 m/s of climb for four minutes, by barometer and GPS alike.
        for i in 1...240 {
            h.advance(1)
            h.tick()
            h.feedHere(north: Double(i) * 4, alt: 2500 + Double(i) * 0.5, p: hPa(base + Double(i) * 0.5))
        }
        XCTAssertTrue(h.m.s.sawLiftRide, "100 m above the session's lowest good fix")
        h.clear()
        h.run(seconds: 600) { i in (960, Double(i) * 25) }
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        XCTAssertEqual(h.notifies, [.boundary])
    }

    func testClimbOutsideTheResortIsNotALiftRide() {
        // Leaving a resort up a mountain pass: 300 m of climb, all of it outside.
        let h = Harness()
        h.startWaiting()
        let base = TrackerMachine.pressureAltitude(750)
        h.checkAt()
        for i in 1...600 {
            h.advance(1)
            h.tick()
            guard h.m.isTracking else { break }
            let up = Double(i)
            h.feedHere(east: Double(i) * 25, alt: 2500 + up, p: hPa(base + up))
        }
        XCTAssertEqual(h.m.state, .waiting, "only fixes inside the resort count toward a lift ride")
        XCTAssertEqual(h.transitions.last?.2.kind, .droveBy)
    }

    func testLiftRideByGPSWhenThereIsNoBarometer() {
        let h = Harness()
        h.startWaiting()
        h.checkAt(p: nil)
        for i in 1...240 {
            h.advance(1)
            h.tick()
            h.feedHere(north: Double(i) * 4, alt: 2500 + Double(i) * 0.5, p: nil)
        }
        XCTAssertTrue(h.m.s.sawLiftRide)
    }

    func testBarometerOverridesGPSAltitude() {
        let h = Harness()
        h.startWaiting()
        h.checkAt()
        for i in 1...240 {
            h.advance(1)
            h.tick()
            h.feedHere(north: Double(i) * 4, alt: 2500 + Double(i), p: 750)
        }
        XCTAssertFalse(h.m.s.sawLiftRide, "GPS says 240 m up, the barometer says flat")
        for i in 1...240 {
            h.advance(1)
            h.tick()
            h.feedHere(north: 960 - Double(i) * 4, acc: 30, alt: 2500 + Double(i) * 0.5, p: 750)
        }
        XCTAssertFalse(h.m.s.sawLiftRide)
    }

    func testRoughFixesDoNotCountTowardALiftRide() {
        // Rough: worse than outside_min_accuracy_m (50 m), though still recorded (up to 100 m).
        let h = Harness()
        h.startWaiting()
        let base = TrackerMachine.pressureAltitude(750)
        h.checkAt()
        for i in 1...240 {
            h.advance(1)
            h.tick()
            h.feedHere(north: Double(i) * 4, acc: 60, alt: 2500 + Double(i), p: hPa(base + Double(i)))
        }
        XCTAssertFalse(h.m.s.sawLiftRide, "only good fixes count")
    }

    func testFixesUpToOutsideMinAccuracyCountTowardALiftRide() {
        // 0.8.5: the climb's good fixes are the outside rule's, no worse than 50 m (a phone deep in
        // a pocket on a chairlift), not good_fix_accuracy_m.
        let h = Harness()
        h.startWaiting()
        let base = TrackerMachine.pressureAltitude(750)
        h.checkAt(acc: 45)
        while h.m.state == .waiting { h.advance(1); h.tick() }  // a 45 m fix arrives at the check's end
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.m.s.lowestBaroAltM ?? 0, base, accuracy: 0.01, "the arrival's 45 m fix sets the lowest point")
        for i in 1...240 {
            h.advance(1)
            h.tick()
            h.feedHere(north: Double(i) * 4, acc: i.isMultiple(of: 2) ? 30 : 50, alt: 2500 + Double(i) * 0.5,
                       p: hPa(base + Double(i) * 0.5))
        }
        XCTAssertTrue(h.m.s.sawLiftRide)
    }

    func testDriveByWhilePaused() {
        let h = Harness()
        h.startWaiting()
        h.checkAt()
        h.advance(1); h.feedHere(east: 2000)  // one good fix outside, then the GPS goes quiet
        let since = h.m.s.outsideSince!
        while h.m.state == .riding { h.advance(1); h.tick() }
        XCTAssertEqual(h.m.state, .paused)
        h.clear()
        h.now = since + 300_000; h.tick()
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertEqual(h.events.last?.state, .waiting)
        XCTAssertEqual(h.transitions.last?.0, .paused)
    }

    func testSessionStartedInsideStopsAsBefore() {
        let h = Harness()
        XCTAssertNil(h.start())
        XCTAssertFalse(h.m.s.fromWaiting)
        h.run(seconds: 600) { i in (0, Double(i) * 25) }
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .boundary)
    }

    // MARK: - Drive-by dwell (0.8.5)

    func testDwellInTheResortMakesTheSessionReal() {
        // A beginner day: nothing climbs 100 m, but a quarter of an hour at the resort is no drive-by.
        let h = Harness()
        h.startWaiting()
        h.checkAt()
        h.run(seconds: 800) { _ in (0, 0) }  // at the base: Riding, then Paused
        XCTAssertEqual(h.m.state, .paused, "Paused counts too")
        XCTAssertEqual(h.m.s.dwellMs, 800_000)
        XCTAssertFalse(h.m.s.dwelled)
        XCTAssertFalse(h.m.s.sawLiftRide)

        // Leaving now (another minute inside on the way out) is still a drive-by...
        let early = Harness(config: h.m.config, now: h.now, state: h.m.s)
        early.run(seconds: 600) { i in (0, Double(i) * 25) }
        XCTAssertEqual(early.m.state, .waiting)
        XCTAssertEqual(early.transitions.last?.2.kind, .droveBy)

        // ...but after drive_by_dwell_s (900 s by default) inside, leaving ends the day.
        h.run(seconds: 99) { _ in (0, 0) }
        XCTAssertFalse(h.m.s.dwelled)
        h.run(seconds: 1) { _ in (0, 0) }
        XCTAssertTrue(h.m.s.dwelled)
        h.clear()
        h.run(seconds: 600) { i in (0, Double(i) * 25) }
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        XCTAssertEqual(h.notifies, [.boundary])
    }

    func testDwellAddsUpAndSkipsTheTimeTheOutsideTimerRuns() {
        let h = Harness()
        h.startWaiting()
        h.checkAt()
        h.run(seconds: 500) { _ in (0, 0) }
        XCTAssertEqual(h.m.s.dwellMs, 500_000)
        // Out past the buffer for 200 s, less than outside_stop_s, then back in.
        h.advance(1); h.feedHere(east: 2000)
        XCTAssertNotNil(h.m.s.outsideSince)
        for _ in 0..<200 { h.advance(1); h.tick() }
        h.advance(1); h.feedHere()
        XCTAssertNil(h.m.s.outsideSince)
        XCTAssertEqual(h.m.s.dwellMs, 501_000, "the 201 s the outside timer ran are not counted")
        h.run(seconds: 398) { _ in (0, 0) }
        XCTAssertFalse(h.m.s.dwelled)
        h.run(seconds: 1) { _ in (0, 0) }
        XCTAssertTrue(h.m.s.dwelled, "500 + 1 + 399 s inside")
    }

    func testDwellComesFromTheServerAndDefaultsTo900() {
        XCTAssertNil(TestResort.tunables().driveByDwellS)
        XCTAssertEqual(TestResort.tunables().driveByDwell, 900, "a server that leaves drive_by_dwell_s out means 900 s")
        var t = TestResort.tunables()
        t.driveByDwellS = 60
        let h = Harness(config: TestResort.config(tunables: t))
        h.startWaiting()
        h.checkAt()
        h.run(seconds: 59) { _ in (0, 0) }
        XCTAssertFalse(h.m.s.dwelled)
        h.run(seconds: 1) { _ in (0, 0) }
        XCTAssertTrue(h.m.s.dwelled)
    }

    func testDwellCountsTheTimeAwayAsTheOutsideTimerStood() throws {
        let h = Harness()
        h.startWaiting()
        h.checkAt()
        h.run(seconds: 600) { _ in (0, 0) }
        let inside = try JSONDecoder().decode(MachineState.self, from: JSONEncoder().encode(h.m.s))
        let r = Harness(now: h.now + 400_000, state: inside)
        r.m.restore(now: r.now)
        r.collect()
        XCTAssertTrue(r.m.s.dwelled, "the app was gone 400 s with the outside timer off: 600 + 400 s")

        h.advance(1); h.feedHere(east: 2000)  // a good fix outside starts the outside timer
        let outside = try JSONDecoder().decode(MachineState.self, from: JSONEncoder().encode(h.m.s))
        let o = Harness(now: h.now + 400_000, state: outside)
        o.m.restore(now: o.now)
        o.collect()
        XCTAssertFalse(o.m.s.dwelled)
        XCTAssertEqual(o.m.s.dwellMs, 601_000, "gone with the outside timer running: not counted")
        o.run(seconds: 299) { _ in (0, 0) }
        XCTAssertTrue(o.m.s.dwelled, "counting again from the relaunch")
    }

    func testSessionStartedInsideHasNoDwellToCount() {
        let h = Harness()
        XCTAssertNil(h.start())
        h.run(seconds: 60) { _ in (0, 0) }
        XCTAssertEqual(h.m.s.dwellMs, 0, "only a session begun from Waiting needs it")
        XCTAssertFalse(h.m.mayBeDriveBy)
    }

    // MARK: - Rough-fix START (0.8.5)

    func testRoughFixStartBeginsAsFromWaiting() {
        let h = Harness()
        // 200 m past the buffer on a fix good only to 300 m: maybe inside, maybe a car driving past.
        XCTAssertNil(h.start(east: 1700, acc: 300))
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertTrue(h.m.s.fromWaiting, "the drive-by rule applies")
        let wire = h.out.filter { if case .log = $0 { return false } else { return true } }
        guard case .leadPing(let wait)? = wire.first else { return XCTFail("the waiting ping goes first: \(wire)") }
        XCTAssertEqual(wait.state, .waiting)
        XCTAssertNil(wait.fix)
        XCTAssertNil(wait.resortId)
        XCTAssertNil(wait.reason)
        XCTAssertEqual(wait.t, h.now)
        XCTAssertEqual(wire.filter { if case .leadPing = $0 { return true } else { return false } }.count, 1)
        XCTAssertEqual(h.events.map(\.state), [.riding], "then the usual start of riding, no waiting state event")
        XCTAssertEqual(h.events.first?.resortId, TestResort.resortID)
        XCTAssertEqual(h.events.first?.t, h.now)
        XCTAssertTrue(h.pings.isEmpty, "the riding ping waits for a fix inside")
        h.clear()
        h.advance(1); h.feedHere(east: 1400)
        XCTAssertEqual(h.pings.map(\.state), [.riding])
        XCTAssertNotNil(h.pings.first?.fix)
        XCTAssertEqual(h.pings.first?.resortId, TestResort.resortID)
    }

    func testRoughFixStartDrivingPastGoesBackToWaiting() {
        let h = Harness()
        XCTAssertNil(h.start(east: 1700, acc: 300))
        h.clear()
        // The GPS settles: the car is on the road east of Test Peak, heading away.
        h.run(seconds: 600) { i in (0, 1700 + Double(i) * 25) }
        XCTAssertEqual(h.m.state, .waiting, "a drive-by, not a stop")
        XCTAssertEqual(h.transitions.last?.2.kind, .droveBy)
        XCTAssertTrue(h.notifies.isEmpty)
        XCTAssertEqual(h.events.last?.state, .waiting)
        XCTAssertEqual(h.events.last?.resortId, TestResort.resortID)
        XCTAssertEqual(h.pings.last?.state, .waiting)
        XCTAssertTrue(h.records.isEmpty, "nothing inside was ever recorded")
    }

    func testStartOnAFixCenteredInsideIsAnOrdinaryStart() {
        let inside = Harness()
        XCTAssertNil(inside.start(east: 1400, acc: 300), "400 m past the boundary: inside the 500 m buffer")
        XCTAssertEqual(inside.m.state, .riding)
        XCTAssertFalse(inside.m.s.fromWaiting)
        XCTAssertFalse(inside.out.contains { if case .leadPing = $0 { return true } else { return false } })
        let good = Harness()
        XCTAssertNil(good.start(east: 1520, acc: 50))
        XCTAssertEqual(good.m.state, .waiting, "a good fix 20 m past the buffer is outside: no slack")
        let rough = Harness()
        XCTAssertNil(rough.start(east: 1520, acc: 60))
        XCTAssertEqual(rough.m.state, .riding, "a rough one may be inside")
        XCTAssertTrue(rough.m.s.fromWaiting)
    }

    // MARK: - Start anyway (0.8.1)

    func testStartAnywayAfterABatteryStopLastsTheDay() {
        let h = Harness()
        h.start()
        h.battery(9)
        XCTAssertEqual(h.m.s.stopReason, .lowBattery)
        XCTAssertEqual(h.start(), .batteryLow(pct: 9))
        h.clear()
        h.m.allowLowBattery(now: h.now)
        h.collect()
        XCTAssertNil(h.start())
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertTrue(h.m.s.lowPower, "the saver still applies")
        XCTAssertEqual(h.events.first?.state, .riding, "the usual state event, nothing new")
        XCTAssertEqual(h.pings.first?.batt, 9)
        h.battery(5)
        XCTAssertEqual(h.m.state, .riding, "below the stop level for the rest of the day")
        h.stop()
        XCTAssertNil(h.start(), "later STARTs that day don't ask again")
        h.stop()
        h.now = ms(2026, 12, 9, 8, 0)
        XCTAssertEqual(h.start(), .batteryLow(pct: 5), "the next day the stop rule is back")
    }

    func testStartAnywayAfterARefusedStartCoversWaitingToo() {
        let h = Harness()
        h.battery(8)
        XCTAssertEqual(h.start(east: 6000), .batteryLow(pct: 8))
        XCTAssertTrue(h.out.isEmpty, "a refused START sends nothing")
        h.m.allowLowBattery(now: h.now)
        XCTAssertNil(h.start(east: 6000))
        XCTAssertEqual(h.m.state, .waiting)
        h.battery(7)
        XCTAssertEqual(h.m.state, .waiting, "no battery stop while waiting either")
        h.checkAt()
        XCTAssertEqual(h.m.state, .riding)
        h.battery(6)
        XCTAssertEqual(h.m.state, .riding)
    }

    func testRiderDateIsTheResortsInASessionAndThePhonesOtherwise() {
        // 1:00 AM in Denver is still the evening before in Honolulu.
        let h = Harness(now: ms(2026, 12, 9, 1, 0))
        h.m.phoneZone = TimeZone(identifier: "Pacific/Honolulu")!
        XCTAssertEqual(h.m.riderDate(h.now), "2026-12-08", "before any session: the phone's date")
        XCTAssertNil(h.start())
        XCTAssertEqual(h.m.riderDate(h.now), "2026-12-09", "in a session: the resort's date")
        h.stop()
        XCTAssertEqual(h.m.riderDate(h.now), "2026-12-08", "after it: the phone's date again")
        let w = Harness(now: ms(2026, 12, 9, 1, 0))
        w.m.phoneZone = TimeZone(identifier: "Pacific/Honolulu")!
        w.startWaiting()
        XCTAssertEqual(w.m.riderDate(w.now), "2026-12-08", "while waiting: the phone's date")
    }

    func testStartAnywayIsDatedByThePhoneNotTheLastResort() {
        // 1:00 AM in Denver is still the evening before in Honolulu, where this phone's clock is set.
        let h = Harness(now: ms(2026, 12, 9, 1, 0))
        h.m.phoneZone = TimeZone(identifier: "Pacific/Honolulu")!
        XCTAssertNil(h.start())
        h.battery(9)
        XCTAssertEqual(h.m.s.stopReason, .lowBattery)
        h.m.allowLowBattery(now: h.now)
        XCTAssertEqual(h.m.s.batteryStopOffDate, "2026-12-08", "the phone's date, not the last resort's")
        // Start anyway away from the resort: Waiting goes by the phone's date, so it holds.
        XCTAssertNil(h.start(east: 6000))
        XCTAssertEqual(h.m.state, .waiting)
        h.battery(8)
        XCTAssertEqual(h.m.state, .waiting, "no battery stop right after Start anyway")
        // Arriving at Test Peak, where it is already the next day: it still holds.
        h.checkAt()
        XCTAssertEqual(h.m.state, .riding)
        h.battery(7)
        XCTAssertEqual(h.m.state, .riding)

        // Start anyway at the resort itself, right after its battery stop.
        let r = Harness(now: ms(2026, 12, 9, 1, 0))
        r.m.phoneZone = TimeZone(identifier: "Pacific/Honolulu")!
        r.start()
        r.battery(9)
        r.m.allowLowBattery(now: r.now)
        XCTAssertNil(r.start())
        r.battery(8)
        XCTAssertEqual(r.m.state, .riding, "in a session at a resort a day ahead, the phone's date still counts")
        r.stop()
        r.now = ms(2026, 12, 10, 8, 0)
        XCTAssertEqual(r.start(), .batteryLow(pct: 8), "and the next day the stop rule is back")
    }

    func testMachineStateWithTheNewFieldsSurvivesDisk() throws {
        let h = Harness()
        h.startWaiting()
        h.m.allowLowBattery(now: h.now)
        h.checkAt()
        h.run(seconds: 30) { _ in (0, 0) }
        let back = try JSONDecoder().decode(MachineState.self, from: JSONEncoder().encode(h.m.s))
        XCTAssertEqual(back, h.m.s)
        XCTAssertTrue(back.fromWaiting)
        XCTAssertEqual(back.batteryStopOffDate, "2026-12-08")
        XCTAssertEqual(back.dwellMs, 30_000)
        XCTAssertEqual(back.dwellCountedTo, h.now)

        // A state file from before 0.8.5 has no dwell yet: it counts from the session's start, so a
        // real day stays a day.
        var older = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(h.m.s)) as? [String: Any])
        for key in ["dwellMs", "dwellCountedTo", "dwelled"] { XCTAssertNotNil(older.removeValue(forKey: key)) }
        let old = try JSONDecoder().decode(MachineState.self, from: JSONSerialization.data(withJSONObject: older))
        XCTAssertEqual(old.dwellMs, 0)
        XCTAssertNil(old.dwellCountedTo)
        XCTAssertFalse(old.dwelled)
        XCTAssertTrue(old.fromWaiting)
        let r = Harness(now: h.now, state: old)
        r.advance(10); r.tick()
        XCTAssertEqual(r.m.s.dwellMs, 40_000, "30 s before the save and 10 s after")
    }
}
