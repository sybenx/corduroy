package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

/** A made-up resort far from anyone's home: a 2 km square in a wilderness. */
private const val CLAT = 45.100
private const val CLON = -115.200
private const val EAST_EDGE = -115.185
private const val TZ = "America/Boise"

class FakeClock(var t: Long) : Clock {
    override fun now() = t
    fun advance(ms: Long) {
        t += ms
    }
}

class FakeBattery(var percent: Int = 80, var charging: Boolean = false) : BatterySource {
    override fun read() = Battery(percent, charging)
}

class FakePorts : TrackerPorts {
    var gpsOn = false
    var gpsInterval = 0L
    var motionArmed = false
    val recorded = mutableListOf<Fix>()
    val lives = mutableListOf<LivePing>()
    val events = mutableListOf<StateEvent>()
    val notices = mutableListOf<Pair<StopReason, String>>()
    var saved: Session? = null
    var wake: Long? = null
    var finishedCount = 0
    val logs = mutableListOf<String>()
    private var ids = 0

    override fun gps(on: Boolean, intervalMs: Long) {
        gpsOn = on; if (on) gpsInterval = intervalMs
    }
    override fun motion(armed: Boolean) {
        motionArmed = armed
    }
    override fun record(fix: Fix) {
        recorded += fix
    }
    override fun live(ping: LivePing) {
        lives += ping
    }
    override fun event(e: StateEvent) {
        events += e
    }
    override fun notifyStopped(reason: StopReason, title: String, text: String) {
        notices += reason to title
    }
    override fun save(s: Session) {
        saved = s
    }
    override fun wakeAt(t: Long?) {
        wake = t
    }
    override fun finished() {
        finishedCount++
    }
    override fun log(msg: String) {
        logs += msg
    }
    override fun newId() = "id-${ids++}"
}

class TrackerMachineTest {

    private val area = Area(
        listOf(
            listOf(
                listOf(
                    doubleArrayOf(-115.215, 45.090), doubleArrayOf(-115.185, 45.090),
                    doubleArrayOf(-115.185, 45.110), doubleArrayOf(-115.215, 45.110),
                    doubleArrayOf(-115.215, 45.090),
                ),
            ),
        ),
    )
    private val tunables = Tunables() // contract defaults: 1 s fixes, 120 s pause, 300 s outside, 50 m
    private val today = LocalDate.of(2026, 12, 7)
    private val trip = TripInfo("trip-1", "Test Peak", TZ, "16:00", 500.0, "2026-12-06", "2026-12-12")
    private val config = TrackerConfig("rider-1", 0, trip, area, tunables)

    /** 9:00 am resort time on the test day. */
    private val nineAm = ZonedDateTime.of(today.atTime(9, 0), ZoneId.of(TZ)).toInstant().toEpochMilli()

    private lateinit var clock: FakeClock
    private lateinit var battery: FakeBattery
    private lateinit var ports: FakePorts
    private lateinit var m: TrackerMachine

    @Before
    fun setUp() {
        clock = FakeClock(nineAm)
        battery = FakeBattery()
        ports = FakePorts()
        m = TrackerMachine(clock, battery, ports)
    }

    private fun fix(lat: Double = CLAT, lon: Double = CLON, acc: Double? = 5.0) =
        Fix(t = clock.now(), lat = lat, lon = lon, alt = 2500.0, spd = 0.0, acc = acc, p = 750.0)

    /** Feeds one fix per second for [seconds], calling tick like the service does. */
    private fun feed(seconds: Int, make: (Int) -> Fix?) {
        for (i in 0 until seconds) {
            clock.advance(1000)
            make(i)?.let { m.onFix(it) }
            m.tick()
        }
    }

    private fun started(): TrackerMachine {
        assertEquals(StartResult.Started, m.start(config, fix()))
        return m
    }

    // ---------------------------------------------------------------- START

    @Test fun startInsideGoesRiding() {
        started()
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue(ports.gpsOn)
        assertEquals(1000L, ports.gpsInterval)
        assertFalse(ports.motionArmed)
        assertEquals(1, ports.recorded.size)
        assertEquals(TrackerState.RIDING, ports.events.single().state)
        val ping = ports.lives.single()
        assertEquals(TrackerState.RIDING, ping.state)
        assertNotNull(ping.fix)
        assertEquals(TrackerState.RIDING, ports.saved!!.state)
        assertNotNull(ports.wake)
    }

    @Test fun startOutsideIsRefusedWithDistance() {
        val r = m.start(config, fix(lon = EAST_EDGE + 0.03)) // about 2.4 km east of the edge
        assertTrue(r is StartResult.Refused)
        assertTrue((r as StartResult.Refused).why, r.why.contains("Test Peak") && r.why.contains("km"))
        assertEquals(TrackerState.OFF, m.session.state)
        assertFalse(ports.gpsOn)
        assertTrue(ports.recorded.isEmpty())
        assertTrue(ports.lives.isEmpty())
        assertTrue(ports.events.isEmpty())
    }

    @Test fun startInsideBufferWorks() {
        // 300 m past the east edge, buffer is 500 m.
        val r = m.start(config, fix(lon = EAST_EDGE + 0.0038))
        assertEquals(StartResult.Started, r)
    }

    @Test fun startNeedsATripTodayAndOpenLifts() {
        assertTrue(m.start(null, fix()) is StartResult.Refused)
        assertTrue(m.start(config.copy(trip = null, area = null), fix()) is StartResult.Refused)
        val upcoming = config.copy(trip = trip.copy(startDate = "2026-12-20", endDate = "2026-12-24"))
        val r1 = m.start(upcoming, fix()) as StartResult.Refused
        assertTrue(r1.why, r1.why.contains("Dec 20"))
        val past = config.copy(trip = trip.copy(startDate = "2026-11-01", endDate = "2026-11-05"))
        assertTrue(m.start(past, fix()) is StartResult.Refused)
        // A trip that starts today is fine.
        val startsToday = config.copy(trip = trip.copy(startDate = "2026-12-07"))
        assertEquals(StartResult.Started, TrackerMachine(clock, battery, FakePorts()).start(startsToday, fix()))
        // 5:31 pm: lifts closed at 4:00 plus 90 min.
        clock.t = nineAm + (8 * 60 + 31) * 60_000L
        val r2 = m.start(config, fix()) as StartResult.Refused
        assertTrue(r2.why, r2.why.contains("closed"))
        assertEquals(TrackerState.OFF, m.session.state)
    }

    @Test fun startNeedsALocationAndBattery() {
        assertTrue(m.start(config, null) is StartResult.Refused)
        battery.percent = 8
        assertTrue(m.start(config, fix()) is StartResult.Refused)
        battery.charging = true
        assertEquals(StartResult.Started, m.start(config, fix()))
    }

    // ---------------------------------------------------------------- Riding <-> Paused

    @Test fun stillForPauseWindowGoesPaused() {
        started()
        // GPS jitter of a few meters is not movement.
        feed(119) { i -> fix(lat = CLAT + (i % 3) * 0.00003) }
        assertEquals(TrackerState.RIDING, m.session.state)
        feed(2) { fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        assertFalse(ports.gpsOn)
        assertTrue(ports.motionArmed)
        assertEquals(TrackerState.PAUSED, ports.events.last().state)
        assertEquals(TrackerState.PAUSED, ports.lives.last().state)
        assertTrue(m.session.reason.contains("2 min"))
    }

    @Test fun noFixesAtAllAlsoPauses() {
        started()
        feed(121) { null } // indoors, GPS finds nothing
        assertEquals(TrackerState.PAUSED, m.session.state)
    }

    @Test fun movingKeepsRiding() {
        started()
        // 10 m/s down the hill for 10 minutes, staying inside.
        feed(600) { i -> fix(lat = 45.095 + i * 0.00001) }
        assertEquals(TrackerState.RIDING, m.session.state)
        assertEquals(601, ports.recorded.size)
    }

    @Test fun motionWakesPausedAndStillnessNeverStops() {
        started()
        feed(130) { fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        // A two-hour lunch: still Paused, nothing stops it.
        repeat(120) { clock.advance(60_000); m.tick() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        m.onMotion()
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue(ports.gpsOn)
        assertFalse(ports.motionArmed)
        assertEquals("Moving again", m.session.reason)
        val ping = ports.lives.last()
        assertEquals(TrackerState.RIDING, ping.state)
        assertNotNull("riding pings carry a fix", ping.fix)
        // Motion while riding does nothing.
        val events = ports.events.size
        m.onMotion()
        assertEquals(events, ports.events.size)
    }

    @Test fun pausedLooksWithGpsNowAndThen() {
        started()
        feed(130) { fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        // Probe after paused_probe_s.
        clock.advance(tunables.pausedProbeS * 1000)
        m.tick()
        assertTrue("probe turns GPS on", ports.gpsOn)
        assertEquals(TrackerState.PAUSED, m.session.state)
        // Same spot: probe ends, GPS off again.
        m.onFix(fix(lat = CLAT + 0.00005))
        assertFalse(ports.gpsOn)
        assertEquals(TrackerState.PAUSED, m.session.state)
        // Next probe finds the rider 500 m away: the motion sensor missed it.
        clock.advance(tunables.pausedProbeS * 1000)
        m.tick()
        assertTrue(ports.gpsOn)
        m.onFix(fix(lat = CLAT + 0.0045))
        assertEquals(TrackerState.RIDING, m.session.state)
    }

    @Test fun probeWithoutAGoodFixTimesOut() {
        started()
        feed(130) { fix() }
        clock.advance(tunables.pausedProbeS * 1000)
        m.tick()
        assertTrue(ports.gpsOn)
        m.onFix(fix(acc = 200.0)) // too rough to judge
        assertTrue(ports.gpsOn)
        clock.advance(tunables.probeWindowS * 1000)
        m.tick()
        assertFalse(ports.gpsOn)
        assertEquals(TrackerState.PAUSED, m.session.state)
    }

    // ---------------------------------------------------------------- boundary

    private val farEast = EAST_EDGE + 0.02 // about 1.6 km past the edge

    @Test fun outsideFiveMinutesStopsWithNotification() {
        started()
        val before = ports.recorded.size
        feed(299) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.RIDING, m.session.state)
        feed(2) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
        assertEquals(StopReason.BOUNDARY, ports.notices.single().first)
        assertFalse(ports.gpsOn)
        assertFalse(ports.motionArmed)
        assertEquals(1, ports.finishedCount)
        assertNull(ports.wake)
        assertEquals("nothing from outside is recorded", before, ports.recorded.size)
        assertTrue("no ping carries an outside fix", ports.lives.all { it.fix == null || area.distanceOutsideM(it.fix!!.lat, it.fix!!.lon) <= 500 })
        val last = ports.lives.last()
        assertEquals(TrackerState.STOPPED, last.state)
        assertEquals(StopReason.BOUNDARY, last.reason)
        assertEquals(StopReason.BOUNDARY, ports.events.last().reason)
    }

    @Test fun badAccuracyFixesOutsideDoNothing() {
        started()
        feed(600) { i -> fix(lon = farEast + i * 0.00001, acc = 80.0) }
        assertTrue(m.session.state.active)
        assertNull(m.session.outsideSince)
        assertTrue(ports.notices.isEmpty())
    }

    @Test fun oneBadFixDoesNothingAndGoodInsideResets() {
        started()
        // One wild fix outside with poor accuracy: no timer.
        clock.advance(1000); m.onFix(fix(lon = farEast, acc = 120.0))
        assertNull(m.session.outsideSince)
        // Good outside for 4 minutes, then a good fix back inside resets.
        feed(240) { i -> fix(lon = farEast + i * 0.00001) }
        assertNotNull(m.session.outsideSince)
        clock.advance(1000); m.onFix(fix(lon = CLON + 0.001))
        assertNull(m.session.outsideSince)
        feed(240) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.RIDING, m.session.state)
        feed(70) { i -> fix(lon = farEast + 0.003 + i * 0.00001) }
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
    }

    @Test fun badFixesInsideDoNotResetTheOutsideTimer() {
        started()
        feed(100) { i -> fix(lon = farEast + i * 0.00001) }
        val since = m.session.outsideSince
        assertNotNull(since)
        feed(100) { i -> fix(lon = CLON + i * 0.00001, acc = 90.0) }
        assertEquals(since, m.session.outsideSince)
        feed(101) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
    }

    @Test fun outsideThenStillStillStops() {
        started()
        // Drives out of the area and parks: Paused, then stopped by the outside rule.
        feed(30) { i -> fix(lon = farEast + i * 0.0003) }
        feed(130) { fix(lon = farEast + 0.009) }
        assertEquals(TrackerState.PAUSED, m.session.state)
        val wake = ports.wake!!
        clock.t = wake
        m.tick()
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
        assertEquals(1, ports.notices.size)
    }

    // ---------------------------------------------------------------- day over

    @Test fun dayOverStopsRidingByResortClock() {
        started()
        val over = ZonedDateTime.of(today.atTime(17, 30), ZoneId.of(TZ)).toInstant().toEpochMilli()
        assertEquals(over, m.session.dayOverAt)
        clock.t = over - 1000
        m.onFix(fix(lat = CLAT + 0.001)); m.tick()
        assertEquals(TrackerState.RIDING, m.session.state)
        clock.t = over
        m.tick()
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.DAY_OVER, m.session.stopReason)
        assertEquals(StopReason.DAY_OVER, ports.notices.single().first)
    }

    @Test fun dayOverStopsPausedThroughTheWakeAlarm() {
        started()
        feed(130) { fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        // Lunch runs into the evening: the alarm walks the machine to day over.
        var guard = 0
        while (m.session.state.active && guard++ < 1000) {
            clock.t = ports.wake!!
            m.tick()
            if (ports.gpsOn) m.onFix(fix()) // probes see the same spot
        }
        assertEquals(StopReason.DAY_OVER, m.session.stopReason)
        assertEquals(1, ports.notices.size)
    }

    @Test fun dayOverIgnoresThePhonesOwnZone() {
        // The resort is in Boise time; the same instant in UTC is a different wall clock.
        val over = DayRules.dayOverAt(today, "16:00", "America/New_York", 90)
        val expected = ZonedDateTime.of(today.atTime(17, 30), ZoneId.of("America/New_York")).toInstant().toEpochMilli()
        assertEquals(expected, over)
        assertEquals(LocalDate.of(2026, 12, 7), DayRules.localDate(nineAm, TZ))
    }

    // ---------------------------------------------------------------- battery

    @Test fun lowBatteryDropsRateAndFlags() {
        started()
        battery.percent = 19
        m.onBattery(battery.read())
        assertTrue(m.session.lowPower)
        assertEquals(30_000L, ports.gpsInterval)
        assertTrue(ports.lives.last().lowPower)
        assertTrue(ports.events.last().lowPower)
        battery.charging = true
        m.onBattery(battery.read())
        assertFalse(m.session.lowPower)
        assertEquals(1000L, ports.gpsInterval)
    }

    @Test fun batteryUnderStopEndsTrackingWithNotification() {
        started()
        battery.percent = 9
        m.onBattery(battery.read())
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
        assertEquals(StopReason.LOW_BATTERY, ports.notices.single().first)
        assertFalse(ports.gpsOn)
    }

    @Test fun batteryChecksRunWhilePausedToo() {
        started()
        feed(130) { fix() }
        battery.percent = 5
        clock.advance(60_000)
        m.tick()
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
    }

    @Test fun startingLowSetsLowPowerRightAway() {
        battery.percent = 15
        started()
        assertTrue(m.session.lowPower)
        assertEquals(30_000L, ports.gpsInterval)
        assertTrue(ports.lives.single().lowPower)
    }

    // ---------------------------------------------------------------- STOP, live, restart

    @Test fun stopTappedEndsWithoutNotification() {
        started()
        m.stopByUser()
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.USER, m.session.stopReason)
        assertTrue(ports.notices.isEmpty())
        assertEquals(StopReason.USER, ports.lives.last().reason)
        assertEquals(1, ports.finishedCount)
        // Only START restarts it.
        m.onMotion(); m.tick()
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StartResult.Started, m.start(config, fix()))
        assertEquals(TrackerState.RIDING, m.session.state)
    }

    @Test fun livePingsFollowTheInterval() {
        started()
        feed(450) { i -> fix(lat = 45.095 + i * 0.00001) }
        // One at START plus one every 45 s.
        assertEquals(1 + 450 / 45, ports.lives.size)
        assertTrue(ports.lives.all { it.state == TrackerState.RIDING && it.fix != null })
    }

    @Test fun everyTransitionSendsAnEventAndAPing() {
        started()
        feed(130) { fix() }
        m.onMotion()
        m.stopByUser()
        assertEquals(
            listOf(TrackerState.RIDING, TrackerState.PAUSED, TrackerState.RIDING, TrackerState.STOPPED),
            ports.events.map { it.state },
        )
        assertEquals(ports.events.map { it.id }.toSet().size, ports.events.size)
        val states = ports.lives.map { it.state }
        assertTrue(states.containsAll(listOf(TrackerState.PAUSED, TrackerState.STOPPED)))
    }

    @Test fun restoreAfterProcessDeathKeepsGoing() {
        started()
        feed(10) { i -> fix(lat = CLAT + i * 0.0003) }
        val saved = Json.parseSession(Json.session(ports.saved!!))
        val ports2 = FakePorts()
        val m2 = TrackerMachine(clock, battery, ports2)
        clock.advance(30_000)
        m2.restore(config, saved)
        assertEquals(TrackerState.RIDING, m2.session.state)
        assertTrue(ports2.gpsOn)
        assertNotNull(ports2.wake)
    }

    @Test fun restoreAfterTheDayEndedStopsAndTells() {
        started()
        val saved = ports.saved!!
        clock.t = saved.dayOverAt + 3_600_000
        val ports2 = FakePorts()
        TrackerMachine(clock, battery, ports2).restore(config, saved)
        assertEquals(StopReason.DAY_OVER, ports2.saved!!.stopReason)
        assertEquals(StopReason.DAY_OVER, ports2.notices.single().first)
    }

    @Test fun restorePausedRearmsMotion() {
        started()
        feed(130) { fix() }
        val saved = ports.saved!!
        assertEquals(TrackerState.PAUSED, saved.state)
        val ports2 = FakePorts()
        TrackerMachine(clock, battery, ports2).restore(config, saved)
        assertTrue(ports2.motionArmed)
        assertFalse(ports2.gpsOn)
    }

    @Test fun newTunablesApplyMidDay() {
        started()
        m.updateConfig(config.copy(tunables = tunables.copy(fixIntervalMs = 2000, dayOverAfterMin = 30)))
        assertEquals(2000L, ports.gpsInterval)
        val over = ZonedDateTime.of(today.atTime(16, 30), ZoneId.of(TZ)).toInstant().toEpochMilli()
        assertEquals(over, m.session.dayOverAt)
    }
}
