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
        let h = Harness()
        h.startWaiting()
        h.clear()
        while h.m.s.window == nil { h.advance(1); h.tick() }
        h.advance(3); h.feedHere(acc: 40)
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
        let h = Harness()
        h.startWaiting()
        let base = TrackerMachine.pressureAltitude(750)
        h.checkAt()
        for i in 1...240 {
            h.advance(1)
            h.tick()
            h.feedHere(north: Double(i) * 4, acc: 30, alt: 2500 + Double(i), p: hPa(base + Double(i)))
        }
        XCTAssertFalse(h.m.s.sawLiftRide, "only good fixes count")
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
        let w = Harness(now: ms(2026, 12, 9, 1, 0))
        w.m.phoneZone = TimeZone(identifier: "Pacific/Honolulu")!
        w.startWaiting()
        XCTAssertEqual(w.m.riderDate(w.now), "2026-12-08", "while waiting: the phone's date")
    }

    func testMachineStateWithTheNewFieldsSurvivesDisk() throws {
        let h = Harness()
        h.startWaiting()
        h.m.allowLowBattery(now: h.now)
        h.checkAt()
        let back = try JSONDecoder().decode(MachineState.self, from: JSONEncoder().encode(h.m.s))
        XCTAssertEqual(back, h.m.s)
        XCTAssertTrue(back.fromWaiting)
        XCTAssertEqual(back.batteryStopOffDate, "2026-12-08")
    }
}
