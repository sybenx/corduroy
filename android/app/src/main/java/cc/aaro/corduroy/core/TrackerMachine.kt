package cc.aaro.corduroy.core

import kotlin.math.max

/**
 * What the machine asks the phone to do. The Android service implements it;
 * unit tests use a fake that records every call.
 */
interface TrackerPorts {
    /** GPS on at [intervalMs], or off. */
    fun gps(on: Boolean, intervalMs: Long)

    /** Arm or disarm the motion sensor that wakes a Paused tracker. */
    fun motion(armed: Boolean)

    /** Store one fix (always inside boundary plus buffer). */
    fun record(fix: Fix)

    fun live(ping: LivePing)
    fun event(e: StateEvent)

    /** Local notification that tracking ended (boundary, day over, battery). */
    fun notifyStopped(reason: StopReason, title: String, text: String)

    fun save(s: Session)

    /** Wake the machine with [tick] at this UTC ms even if the phone sleeps. Null cancels. */
    fun wakeAt(t: Long?)

    /** Tracking ended: release GPS, sensors and the foreground service. */
    fun finished()

    fun log(msg: String)
    fun newId(): String
}

/** Everything the tracker needs to survive a restart. Persisted on every change. */
data class Session(
    val state: TrackerState = TrackerState.OFF,
    /** Plain words for the main screen: why the last transition happened. */
    val reason: String = "",
    val stopReason: StopReason? = null,
    val since: Long = 0,
    val startedAt: Long = 0,
    /** Resort-local date this session started on, YYYY-MM-DD. */
    val localDate: String = "",
    val dayOverAt: Long = 0,
    val lowPower: Boolean = false,
    /** Last time GPS showed real movement (or the grace start of Riding). */
    val lastMoveAt: Long = 0,
    /** Where the rider was when movement was last seen. */
    val anchor: Fix? = null,
    /** First good fix outside boundary plus buffer, with no good inside fix since. */
    val outsideSince: Long? = null,
    /** Latest fix inside boundary plus buffer. Never a fix from outside. */
    val lastFix: Fix? = null,
    val lastFixAt: Long = 0,
    val lastLiveAt: Long = 0,
    val lastBattery: Int? = null,
    val probing: Boolean = false,
    val probeStartedAt: Long = 0,
    val nextProbeAt: Long = 0,
)

sealed class StartResult {
    data object Started : StartResult()
    data class Refused(val why: String) : StartResult()
}

/**
 * The tracker state machine: Off, Riding, Paused, Stopped.
 *
 * Single-threaded: call it from one thread only. Every input reads the clock
 * itself, so tests drive it with a fake clock and fake battery.
 */
class TrackerMachine(
    private val clock: Clock,
    private val battery: BatterySource,
    private val ports: TrackerPorts,
) {
    var session: Session = Session()
        private set
    var config: TrackerConfig? = null
        private set

    private val t: Tunables get() = config?.tunables ?: Tunables()

    // ------------------------------------------------------------------ START

    /** Checks that need no location. Null when START may go ahead. */
    fun startBlocker(cfg: TrackerConfig?, now: Long = clock.now()): String? {
        val trip = cfg?.trip
        if (cfg == null) return "Can't reach the server yet. Connect once to get today's plan."
        if (trip == null || cfg.area == null) return "No trip is planned right now."
        val today = DayRules.localDate(now, trip.timezone)
        val start = DayRules.parseDate(trip.startDate)
        val end = DayRules.parseDate(trip.endDate)
        if (start != null && today.isBefore(start)) {
            return "Your ${trip.resortName} trip starts ${DayRules.dateText(start)}."
        }
        if (end != null && today.isAfter(end)) return "Your ${trip.resortName} trip has ended."
        val over = DayRules.dayOverAt(today, trip.liftsClose, trip.timezone, cfg.tunables.dayOverAfterMin)
        if (now >= over) return "Lifts are closed for today. START works again tomorrow."
        val b = battery.read()
        if (b != null && !b.charging && b.percent < cfg.tunables.batteryStopPct) {
            return "Battery is at ${b.percent}%. Charge it a bit, then tap START."
        }
        return null
    }

    /** START tapped. [fix] is a fresh position, or null when none could be found. */
    fun start(cfg: TrackerConfig?, fix: Fix?): StartResult {
        val now = clock.now()
        if (session.state.active) return StartResult.Started
        startBlocker(cfg, now)?.let { return refuse(it) }
        cfg!!
        val trip = cfg.trip!!
        if (fix == null) return refuse("Couldn't find your location. Try again outside.")
        val past = cfg.area!!.distanceOutsideM(fix.lat, fix.lon) - trip.bufferM
        if (past > 0) {
            return refuse("START works once you're at ${trip.resortName}. You're ${distanceText(past)} away.")
        }
        config = cfg
        val today = DayRules.localDate(now, trip.timezone)
        val b = battery.read()
        session = Session(
            state = TrackerState.RIDING,
            reason = "Started",
            since = now,
            startedAt = now,
            localDate = today.toString(),
            dayOverAt = DayRules.dayOverAt(today, trip.liftsClose, trip.timezone, t.dayOverAfterMin),
            lowPower = b != null && !b.charging && b.percent < t.batteryLowPct,
            lastMoveAt = now,
            anchor = fix,
            lastFix = fix,
            lastFixAt = now,
            lastBattery = b?.percent,
        )
        ports.log("START at ${trip.resortName}; day over at ${DayRules.clockText(session.dayOverAt, trip.timezone)}")
        ports.record(fix)
        ports.motion(false)
        ports.gps(true, interval())
        announce()
        sendLive(now, force = true)
        persist()
        return StartResult.Started
    }

    /** Meters past boundary plus buffer (0 or less means inside). */
    fun pastEdgeM(cfg: TrackerConfig, fix: Fix): Double {
        val area = cfg.area ?: return 0.0
        return area.distanceOutsideM(fix.lat, fix.lon) - (cfg.trip?.bufferM ?: 0.0)
    }

    private fun refuse(why: String): StartResult {
        ports.log("START refused: $why")
        return StartResult.Refused(why)
    }

    // ------------------------------------------------------------------ inputs

    fun stopByUser() {
        if (!session.state.active) return
        stop(StopReason.USER)
    }

    fun onFix(fix: Fix) {
        val s = session
        if (!s.state.active) return
        if (s.state == TrackerState.PAUSED && !s.probing) return
        val cfg = config ?: return
        val now = clock.now()
        val buffer = cfg.trip?.bufferM ?: 0.0
        val past = (cfg.area?.distanceOutsideM(fix.lat, fix.lon) ?: 0.0) - buffer
        val inside = past <= 0
        val good = fix.acc != null && fix.acc <= t.outsideMinAccuracyM

        var n = s
        if (good) {
            if (!inside && n.outsideSince == null) {
                n = n.copy(outsideSince = now)
                ports.log("Outside the area, ${distanceText(past)} past the edge (acc ${fix.acc?.toInt()} m)")
            } else if (inside && n.outsideSince != null) {
                n = n.copy(outsideSince = null)
                ports.log("Back inside the area")
            }
        }

        if (s.state == TrackerState.PAUSED) {
            // A look while paused, in case the motion sensor missed a start.
            session = n
            if (!good) return
            val anchor = n.anchor ?: n.lastFix
            if (anchor == null || moved(anchor, fix)) {
                if (inside) keep(fix, now)
                enterRiding("Moving again")
            } else {
                endProbe(now, "Still in the same spot")
            }
            if (!checkStops(now)) persist()
            return
        }

        // Riding
        session = n
        if (inside) keep(fix, now)
        trackMovement(fix, now)
        if (checkStops(now)) return
        sendLive(now)
        persistThrottled(now)
    }

    /** Motion sensor fired. Only matters while Paused. */
    fun onMotion() {
        if (session.state != TrackerState.PAUSED) return
        ports.log("Motion sensor: moving")
        enterRiding("Moving again")
    }

    fun onBattery(b: Battery) {
        val s = session
        if (!s.state.active) return
        val now = clock.now()
        if (s.lastBattery != b.percent) session = s.copy(lastBattery = b.percent)
        if (checkStops(now)) return
        val low = !b.charging && b.percent < t.batteryLowPct
        if (low != session.lowPower) {
            session = session.copy(lowPower = low)
            ports.log(if (low) "Battery ${b.percent}%: saving power, fewer fixes" else "Battery ${b.percent}%: full rate again")
            if (session.state == TrackerState.RIDING) ports.gps(true, interval())
            announce()
            sendLive(now, force = true)
            persist()
        }
    }

    /** Called often while Riding, and by the wake-up alarm while the phone sleeps. */
    fun tick() {
        val s = session
        if (!s.state.active) return
        val now = clock.now()
        if (checkStops(now)) return
        when (s.state) {
            TrackerState.RIDING -> {
                if (now - s.lastMoveAt >= t.pauseAfterStillS * 1000) {
                    enterPaused(now)
                } else {
                    sendLive(now)
                    schedule()
                }
            }
            TrackerState.PAUSED -> {
                if (s.probing && now - s.probeStartedAt >= t.probeWindowS * 1000) {
                    endProbe(now, "No clear fix")
                } else if (!s.probing && now >= s.nextProbeAt) {
                    session = s.copy(probing = true, probeStartedAt = now)
                    ports.log("Paused check: GPS on for a quick look")
                    ports.gps(true, t.fixIntervalMs)
                    persist()
                } else {
                    schedule()
                }
            }
            else -> Unit
        }
    }

    /** A newer config arrived (tunables retuned, boundary changed). */
    fun updateConfig(cfg: TrackerConfig) {
        val old = config
        config = cfg
        val s = session
        if (!s.state.active) return
        val trip = cfg.trip ?: return
        val date = DayRules.parseDate(s.localDate) ?: DayRules.localDate(clock.now(), trip.timezone)
        val over = DayRules.dayOverAt(date, trip.liftsClose, trip.timezone, t.dayOverAfterMin)
        if (over != s.dayOverAt) {
            session = s.copy(dayOverAt = over)
            ports.log("Day over moved to ${DayRules.clockText(over, trip.timezone)}")
        }
        if (old?.tunables != cfg.tunables) {
            ports.log("New settings from the server")
            if (session.state == TrackerState.RIDING) ports.gps(true, interval())
        }
        persist()
        if (!checkStops(clock.now())) schedule()
    }

    /** Pick up a saved session after the process or the phone restarted. */
    fun restore(cfg: TrackerConfig?, saved: Session) {
        config = cfg
        session = saved
        if (!saved.state.active) return
        val now = clock.now()
        ports.log("Picked up ${saved.state.wire} after a restart")
        if (checkStops(now)) return
        when (saved.state) {
            TrackerState.RIDING -> {
                // Give GPS a full window to see movement before pausing.
                session = saved.copy(lastMoveAt = now, reason = "Back after a restart")
                ports.motion(false)
                ports.gps(true, interval())
            }
            TrackerState.PAUSED -> {
                session = saved.copy(probing = false, nextProbeAt = max(saved.nextProbeAt, now))
                ports.gps(false, 0)
                ports.motion(true)
            }
            else -> Unit
        }
        persist()
    }

    // ------------------------------------------------------------------ transitions

    private fun enterRiding(reason: String) {
        val now = clock.now()
        session = session.copy(
            state = TrackerState.RIDING,
            reason = reason,
            since = now,
            lastMoveAt = now,
            probing = false,
        )
        ports.log("Riding: $reason")
        ports.motion(false)
        ports.gps(true, interval())
        announce()
        sendLive(now, force = true)
        persist()
    }

    private fun enterPaused(now: Long) {
        val mins = t.pauseAfterStillS / 60.0
        val still = if (mins >= 1 && t.pauseAfterStillS % 60 == 0L) "${mins.toInt()} min" else "${t.pauseAfterStillS} s"
        session = session.copy(
            state = TrackerState.PAUSED,
            reason = "No movement for $still. Picks up again when you move.",
            since = now,
            probing = false,
            nextProbeAt = now + t.pausedProbeS * 1000,
        )
        ports.log("Paused: no movement for ${t.pauseAfterStillS} s")
        ports.gps(false, 0)
        ports.motion(true)
        announce()
        sendLive(now, force = true)
        persist()
    }

    private fun endProbe(now: Long, why: String) {
        session = session.copy(probing = false, nextProbeAt = now + t.pausedProbeS * 1000)
        ports.log("Paused check done: $why")
        ports.gps(false, 0)
        persist()
    }

    private fun stop(reason: StopReason) {
        val now = clock.now()
        val trip = config?.trip
        val resort = trip?.resortName ?: "the resort"
        val (screen, title, text) = when (reason) {
            StopReason.BOUNDARY -> Triple(
                "You left $resort",
                "Tracking ended: you left $resort",
                "Still skiing? Open Corduroy and tap START.",
            )
            StopReason.DAY_OVER -> Triple(
                "Lifts are closed for today",
                "Tracking ended for today",
                "Lifts are closed at $resort. See you tomorrow.",
            )
            StopReason.USER -> Triple("You tapped STOP", "", "")
            StopReason.LOW_BATTERY -> Triple(
                "Battery under ${t.batteryStopPct}%",
                "Tracking ended: battery under ${t.batteryStopPct}%",
                "Charge your phone, then tap START to keep going.",
            )
        }
        session = session.copy(
            state = TrackerState.STOPPED,
            stopReason = reason,
            reason = screen,
            since = now,
            probing = false,
            outsideSince = null,
        )
        ports.log("Stopped: ${reason.wire}")
        ports.gps(false, 0)
        ports.motion(false)
        announce()
        sendLive(now, force = true)
        if (reason != StopReason.USER) ports.notifyStopped(reason, title, text)
        ports.save(session)
        ports.wakeAt(null)
        ports.finished()
    }

    /** True when a stop rule fired (and the machine is now Stopped). */
    private fun checkStops(now: Long): Boolean {
        val s = session
        if (!s.state.active) return true
        if (s.dayOverAt > 0 && now >= s.dayOverAt) {
            stop(StopReason.DAY_OVER); return true
        }
        val out = s.outsideSince
        if (out != null && now - out >= t.outsideStopS * 1000) {
            stop(StopReason.BOUNDARY); return true
        }
        val b = battery.read()
        if (b != null && !b.charging && b.percent < t.batteryStopPct) {
            stop(StopReason.LOW_BATTERY); return true
        }
        return false
    }

    // ------------------------------------------------------------------ helpers

    private fun interval(): Long = if (session.lowPower) t.batteryLowFixIntervalMs else t.fixIntervalMs

    private fun keep(fix: Fix, now: Long) {
        ports.record(fix)
        session = session.copy(lastFix = fix, lastFixAt = now)
    }

    private fun moved(anchor: Fix, fix: Fix): Boolean {
        val radius = max(t.stillRadiusM, (anchor.acc ?: 0.0) + (fix.acc ?: 0.0))
        return distanceM(anchor, fix) > radius
    }

    private fun trackMovement(fix: Fix, now: Long) {
        val s = session
        val a = s.anchor
        session = when {
            a == null -> s.copy(anchor = fix)
            moved(a, fix) -> s.copy(anchor = fix, lastMoveAt = now)
            // Same spot but a sharper fix: tighten the anchor without counting movement.
            (fix.acc ?: Double.MAX_VALUE) < (a.acc ?: Double.MAX_VALUE) -> s.copy(anchor = fix)
            else -> s
        }
    }

    private fun announce() {
        val s = session
        ports.event(
            StateEvent(
                id = ports.newId(),
                t = clock.now(),
                state = s.state,
                reason = if (s.state == TrackerState.STOPPED) s.stopReason else null,
                lowPower = s.lowPower,
            ),
        )
    }

    private fun sendLive(now: Long, force: Boolean = false) {
        val s = session
        if (!force && (s.state != TrackerState.RIDING || now - s.lastLiveAt < t.liveIntervalS * 1000)) return
        val fresh = s.lastFix?.takeIf { now - s.lastFixAt <= (t.pauseAfterStillS + t.liveIntervalS) * 1000 }
        val fix = if (s.state == TrackerState.RIDING) s.lastFix else fresh
        if (s.state == TrackerState.RIDING && fix == null) return // contract: riding needs a fix
        val batt = (battery.read()?.percent ?: s.lastBattery ?: 100).coerceIn(0, 100)
        ports.live(
            LivePing(
                t = now,
                batt = batt,
                state = s.state,
                reason = if (s.state == TrackerState.STOPPED) s.stopReason else null,
                lowPower = s.lowPower,
                fix = fix,
            ),
        )
        session = s.copy(lastLiveAt = now)
    }

    private var lastSaveAt = 0L

    private fun persist() {
        lastSaveAt = clock.now()
        ports.save(session)
        schedule()
    }

    private fun persistThrottled(now: Long) {
        if (now - lastSaveAt >= 10_000) persist()
    }

    /** Earliest time a rule could fire, so the phone wakes for it. */
    private fun schedule() {
        val s = session
        if (!s.state.active) {
            ports.wakeAt(null); return
        }
        val times = mutableListOf<Long>()
        if (s.dayOverAt > 0) times += s.dayOverAt
        s.outsideSince?.let { times += it + t.outsideStopS * 1000 }
        when (s.state) {
            TrackerState.RIDING -> {
                times += s.lastMoveAt + t.pauseAfterStillS * 1000
                times += s.lastLiveAt + t.liveIntervalS * 1000
            }
            TrackerState.PAUSED -> times += if (s.probing) s.probeStartedAt + t.probeWindowS * 1000 else s.nextProbeAt
            else -> Unit
        }
        ports.wakeAt(times.minOrNull())
    }

    companion object {
        fun distanceText(m: Double): String =
            if (m < 1000) "${(m / 10).toInt() * 10 + 10} m" else String.format(java.util.Locale.US, "%.1f km", m / 1000)
    }
}
