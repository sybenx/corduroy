package cc.aaro.corduroy.core

import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * What the machine asks the phone to do. The Android service implements it;
 * unit tests use a fake that records every call.
 */
interface TrackerPorts {
    /** GPS on at [intervalMs], or off. */
    fun gps(on: Boolean, intervalMs: Long)

    /** Arm or disarm the motion sensor (one-shot: re-armed after each paused check). */
    fun motion(armed: Boolean)

    /** Store one fix (always inside boundary plus buffer, never worse than record_max_accuracy_m). */
    fun record(fix: Fix)

    fun live(ping: LivePing)
    fun event(e: StateEvent)

    /** Local notification that tracking ended (boundary, day over, battery). */
    fun notifyStopped(reason: StopReason, title: String, text: String)

    fun save(s: Session)

    /** Save the session resort (boundary included); null clears it. Written when it is picked or updated. */
    fun saveResort(r: ResortInfo?)

    /** Wake the machine with [TrackerMachine.tick] at this UTC ms even if the phone sleeps. Null cancels. */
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
    /** The session resort, picked at START (contract 0.5); its full record is saved beside the session. */
    val resortId: String? = null,
    val resortName: String = "",
    /** Resort-local ski day this session belongs to, YYYY-MM-DD. */
    val skiDate: String = "",
    val dayOverAt: Long = 0,
    val lowPower: Boolean = false,
    /** Last time movement counted (or the start of Riding). */
    val lastMoveAt: Long = 0,
    /** Reference fix for movement; a moved fix replaces it. */
    val ref: Fix? = null,
    /** Good fixes in a row beyond the movement radius from [ref]. */
    val beyond: Int = 0,
    val lastGoodFixAt: Long = 0,
    /** First good fix outside boundary plus buffer, with no good inside fix since. */
    val outsideSince: Long? = null,
    /** A second good outside fix came at least the confirm time after [outsideSince]. */
    val outsideConfirmed: Boolean = false,
    /** Latest recordable fix inside boundary plus buffer. Never a fix from outside. */
    val lastFix: Fix? = null,
    val lastFixAt: Long = 0,
    val lastLiveAt: Long = 0,
    val lastBattery: Int? = null,
    // Paused checks
    val checking: Boolean = false,
    val checkStartedAt: Long = 0,
    val checkSawGood: Boolean = false,
    /** Good fixes seen in the current check. */
    val checkGoodFixes: Int = 0,
    /** The current (or next) check was started by a motion signal: look longer, keep the next gap short. */
    val checkByMotion: Boolean = false,
    val nextCheckAt: Long = 0,
    val checkGapS: Long = 0,
    val lastCheckEndAt: Long = 0,
    /** The pause came from missing fixes (no good fix for the whole window): checks stay frequent. */
    val pausedNoFix: Boolean = false,
    /** Checks in a row that found no good fix at all. */
    val fixlessChecks: Int = 0,
    /** Barometer reading at the last check (or the pause), hPa. */
    val checkPressure: Double? = null,
    val fault: TrackerFault? = null,
)

sealed class StartResult {
    data object Started : StartResult()
    data class Refused(val why: String) : StartResult()
}

/** The ski day a config describes for a moment in time. */
data class DayPlan(val zone: ZoneId, val close: LocalTime, val skiDay: LocalDate, val dayOverAt: Long)

/**
 * The tracker state machine: Off, Riding, Paused, Stopped, following the rules
 * in the contract's `Tunables` description so Android and iPhone match.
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

    /** The session resort: governs the outside rule and day over until the session ends. */
    var resort: ResortInfo? = null
        private set

    private val t: Tunables get() = config?.tunables ?: Tunables()

    /** Latest barometer reading (fed while GPS is on). Not persisted. */
    private var pressureNow: Double? = null

    // ------------------------------------------------------------------ rules

    fun isGood(fix: Fix, tun: Tunables = t) = fix.acc != null && fix.acc <= tun.outsideMinAccuracyM

    private fun recordable(fix: Fix) = fix.acc == null || fix.acc <= t.recordMaxAccuracyM

    /** Meters past the session resort's boundary plus buffer; null without one. */
    private fun pastEdgeM(fix: Fix): Double? = resort?.pastEdgeM(fix.lat, fix.lon)

    /**
     * The resort a fix is at: one whose boundary plus buffer contains it (a
     * rough fix counts when it is outside by no more than its own accuracy);
     * if several do, the one whose boundary is nearest. Null when none does.
     */
    fun pickResort(cfg: TrackerConfig, fix: Fix): ResortInfo? {
        val good = isGood(fix, cfg.tunables)
        return cfg.resorts
            .mapNotNull { r -> r.area?.let { r to it.distanceOutsideM(fix.lat, fix.lon) } }
            .filter { (r, d) -> val past = d - r.bufferM; if (good) past <= 0 else past <= (fix.acc ?: 0.0) }
            .minByOrNull { (_, d) -> d }
            ?.first
    }

    fun dayPlan(r: ResortInfo, now: Long, tun: Tunables = t): DayPlan? {
        val zone = DayRules.zone(r.timezone) ?: return null
        val close = DayRules.close(r.liftsClose) ?: return null
        val after = tun.dayOverAfterMin
        val day = DayRules.skiDay(now, close, zone, after)
        return DayPlan(zone, close, day, DayRules.dayOverAt(day, close, zone, after))
    }

    private fun speedMove(fix: Fix): Boolean {
        val spd = fix.spd ?: return false
        val sa = fix.spdAcc ?: return false
        val acc = fix.acc ?: return false
        return spd >= t.moveSpeedMps && sa <= spd / 2 && acc <= t.goodFixAccuracyM
    }

    private fun beyondRadius(ref: Fix, fix: Fix) =
        distanceM(ref, fix) > max(t.moveRadiusM, (ref.acc ?: 0.0) + (fix.acc ?: 0.0))

    private fun confirmMs() = min(Rules.OUTSIDE_CONFIRM_MS, t.outsideStopS * 1000 / 2)

    // ------------------------------------------------------------------ START

    /** Checks that need no location. Null when START may go ahead. */
    fun startBlocker(cfg: TrackerConfig?, now: Long = clock.now()): String? {
        if (cfg == null) return "Can't reach the server yet. Connect once to get the resort maps."
        if (cfg.resorts.none { it.area != null }) return "Corduroy has no resort maps yet."
        val b = battery.read()
        if (b != null && !b.charging && b.percent <= cfg.tunables.batteryStopPct) {
            return "Battery is at ${b.percent}%. Charge it a bit, then tap START."
        }
        return null
    }

    /** START tapped. [fix] is a fresh position, or null when none came within start_fix_timeout_s. */
    fun start(cfg: TrackerConfig?, fix: Fix?): StartResult {
        val now = clock.now()
        if (session.state.active) return StartResult.Started
        startBlocker(cfg, now)?.let { return refuse(it) }
        cfg!!
        if (fix == null) return refuse("Couldn't find your location. Try again outside.")
        val r = pickResort(cfg, fix) ?: return refuse("You're not at a resort Corduroy has a map for.")
        val plan = dayPlan(r, now, cfg.tunables)
            ?: return refuse("Can't read when ${r.name} closes. Ask whoever runs Corduroy to check it.")
        if (now >= plan.dayOverAt) return refuse("Lifts are closed for today at ${r.name}. START works again tomorrow.")
        config = cfg
        resort = r
        ports.saveResort(r)
        val good = isGood(fix, cfg.tunables)
        val past = r.pastEdgeM(fix.lat, fix.lon) ?: Double.MAX_VALUE
        val b = battery.read()
        val keepIt = past <= 0 && (fix.acc == null || fix.acc <= cfg.tunables.recordMaxAccuracyM)
        session = Session(
            state = TrackerState.RIDING,
            reason = "Started",
            since = now,
            startedAt = now,
            resortId = r.id,
            resortName = r.name,
            skiDate = plan.skiDay.toString(),
            dayOverAt = plan.dayOverAt,
            lowPower = b != null && !b.charging && b.percent <= t.batteryLowPct,
            lastMoveAt = now,
            ref = if (good) fix else null,
            lastGoodFixAt = if (good) now else 0,
            lastFix = if (keepIt) fix else null,
            lastFixAt = if (keepIt) now else 0,
            lastBattery = b?.percent,
        )
        ports.log("START at ${r.name}; day over at ${DayRules.clockText(session.dayOverAt, plan.zone)}")
        if (keepIt) ports.record(fix)
        ports.motion(false)
        ports.gps(true, interval())
        announce()
        sendLive(now, force = true)
        persist()
        return StartResult.Started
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
        if (s.state == TrackerState.PAUSED && !s.checking) return
        val now = clock.now()
        fix.p?.let { pressureNow = it }
        val past = pastEdgeM(fix)
        val inside = past != null && past <= 0
        val good = isGood(fix)

        var n = s
        if (good) n = n.copy(lastGoodFixAt = now)
        if (good && past != null) {
            if (!inside) {
                val since = n.outsideSince
                if (since == null) {
                    n = n.copy(outsideSince = now, outsideConfirmed = false)
                    ports.log("Outside the area, ${distanceText(past)} past the edge (acc ${fix.acc?.toInt()} m)")
                } else if (!n.outsideConfirmed && now - since >= confirmMs()) {
                    n = n.copy(outsideConfirmed = true)
                    ports.log("Still outside after ${(now - since) / 1000} s")
                }
            } else if (n.outsideSince != null) {
                n = n.copy(outsideSince = null, outsideConfirmed = false)
                ports.log("Back inside the area")
            }
        }
        session = n
        if (inside && recordable(fix)) keep(fix, now)
        if (checkStops(now)) return

        if (s.state == TrackerState.PAUSED) {
            checkFix(fix, good, now)
            return
        }
        trackMovement(fix, good, now)
        sendLive(now)
        persistThrottled(now)
    }

    /** Barometer reading in hPa, fed while the barometer runs (with GPS). */
    fun onPressure(hPa: Double) {
        if (hPa > 0) pressureNow = hPa
    }

    /**
     * A platform motion signal (significant-motion sensor). While Paused it
     * triggers a GPS check and resets the check gap to the minimum; it never
     * resumes Riding by itself.
     */
    fun onMotion() {
        val s = session
        if (s.state != TrackerState.PAUSED) return
        val now = clock.now()
        if (s.checking) {
            session = s.copy(checkGapS = t.pausedCheckMinS, checkByMotion = true)
            return
        }
        ports.log("Motion signal while paused: checking now")
        val earliest = s.lastCheckEndAt + t.pausedCheckMinS * 1000
        if (now >= earliest) {
            session = s.copy(checkGapS = t.pausedCheckMinS, checkByMotion = true)
            startCheck(now)
        } else {
            session = s.copy(checkGapS = t.pausedCheckMinS, checkByMotion = true, nextCheckAt = min(s.nextCheckAt, earliest))
            persist()
        }
    }

    fun onBattery(b: Battery) {
        val s = session
        if (!s.state.active) return
        val now = clock.now()
        if (s.lastBattery != b.percent) session = s.copy(lastBattery = b.percent)
        if (checkStops(now)) return
        val low = !b.charging && b.percent <= t.batteryLowPct
        if (low != session.lowPower) {
            session = session.copy(lowPower = low)
            ports.log(if (low) "Battery ${b.percent}%: saving power, fewer fixes" else "Battery ${b.percent}%: full rate again")
            if (session.state == TrackerState.RIDING) ports.gps(true, interval())
            announce()
            sendLive(now, force = true)
            persist()
        }
    }

    /**
     * The phone cannot record right now ([f]), or can again (null). Sends a
     * live ping and a same-state event when a fault starts; pings carry it
     * while it lasts, and the first ping without it clears it on the map.
     */
    fun setFault(f: TrackerFault?) {
        val s = session
        if (!s.state.active || s.fault == f) return
        val now = clock.now()
        session = s.copy(fault = f)
        if (f != null) {
            ports.log("Can't record: ${f.wire}")
            announce(fault = f)
        } else {
            ports.log("Recording again (${s.fault?.wire} cleared)")
        }
        sendLive(now, force = true)
        persist()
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
                if (s.checking && now - s.checkStartedAt >= t.gpsWindowS * 1000) {
                    endCheck(now)
                } else if (!s.checking && now >= s.nextCheckAt) {
                    startCheck(now)
                } else {
                    schedule()
                }
            }
            else -> Unit
        }
    }

    /**
     * A newer config arrived. Its tunables always apply. While tracking, the
     * session resort is refreshed from it only when it carries that resort
     * with a usable boundary, zone and closing time; otherwise the day keeps
     * the one it started with.
     */
    fun updateConfig(cfg: TrackerConfig) {
        val old = config
        config = cfg
        val s = session
        if (!s.state.active) return
        val now = clock.now()
        val fresh = cfg.resorts.firstOrNull { it.id == s.resortId }
        if (fresh != null && fresh.usable) {
            if (fresh.boundaryJson != resort?.boundaryJson || fresh.liftsClose != resort?.liftsClose ||
                fresh.timezone != resort?.timezone || fresh.bufferM != resort?.bufferM
            ) {
                ports.log("Map of ${fresh.name} updated")
                ports.saveResort(fresh)
            }
            resort = fresh
        } else {
            ports.log("New settings don't carry a usable ${s.resortName}; keeping today's")
        }
        val r = resort
        val zone = r?.let { DayRules.zone(it.timezone) }
        val close = r?.let { DayRules.close(it.liftsClose) }
        val day = DayRules.parseDate(s.skiDate)
        if (zone != null && close != null && day != null) {
            val over = DayRules.dayOverAt(day, close, zone, t.dayOverAfterMin)
            if (over != s.dayOverAt) {
                session = session.copy(dayOverAt = over)
                ports.log("Day over moved to ${DayRules.clockText(over, zone)}")
            }
        }
        if (old?.tunables != cfg.tunables) {
            ports.log("New settings from the server")
            if (session.state == TrackerState.RIDING || session.checking) {
                ports.gps(true, if (session.checking) t.fixIntervalMs else interval())
            }
        }
        persist()
        checkStops(now)
    }

    /**
     * Pick up a saved session after the process or the phone restarted. The
     * session resort comes back from [savedResort] (saved at START), else
     * from [cfg] by id. Without a usable one nothing counts as inside, so
     * nothing is recorded or sent until a config carrying it arrives.
     */
    fun restore(cfg: TrackerConfig?, saved: Session, savedResort: ResortInfo? = null) {
        config = cfg
        session = saved
        resort = savedResort?.takeIf { it.id == saved.resortId }
            ?: cfg?.resorts?.firstOrNull { it.id == saved.resortId }
        if (!saved.state.active) return
        val now = clock.now()
        ports.log("Picked up ${saved.state.wire} after a restart")
        if (resort?.usable != true) {
            ports.log("No usable map of ${saved.resortName.ifBlank { "the resort" }}; recording waits for new settings")
        }
        if (checkStops(now)) return
        when (saved.state) {
            TrackerState.RIDING -> {
                // Give GPS a full window to see movement before pausing.
                session = saved.copy(lastMoveAt = now, beyond = 0, reason = "Back after a restart")
                ports.motion(false)
                ports.gps(true, interval())
            }
            TrackerState.PAUSED -> {
                // Look right away: the rider may have moved while the phone was down.
                session = saved.copy(checking = false, beyond = 0, nextCheckAt = now)
                ports.gps(false, 0)
                ports.motion(true)
            }
            else -> Unit
        }
        persist()
    }

    // ------------------------------------------------------------------ movement and checks

    private fun trackMovement(fix: Fix, good: Boolean, now: Long) {
        if (!good) return
        val s = session
        val ref = s.ref
        when {
            ref == null -> session = s.copy(ref = fix, beyond = 0)
            speedMove(fix) -> moved(fix, now)
            beyondRadius(ref, fix) -> {
                val k = s.beyond + 1
                if (k >= Rules.MOVE_CONFIRM_FIXES) moved(fix, now) else session = s.copy(beyond = k)
            }
            s.beyond != 0 -> session = s.copy(beyond = 0)
        }
    }

    private fun moved(fix: Fix, now: Long) {
        session = session.copy(ref = fix, beyond = 0, lastMoveAt = now)
    }

    private fun startCheck(now: Long) {
        session = session.copy(checking = true, checkStartedAt = now, checkSawGood = false, checkGoodFixes = 0, beyond = 0)
        ports.log("Paused check${if (session.checkByMotion) " (motion)" else ""}: GPS on for up to ${t.gpsWindowS} s")
        ports.gps(true, t.fixIntervalMs)
        persist()
    }

    /** A fix during a paused check. Movement against the pause spot resumes Riding. */
    private fun checkFix(fix: Fix, good: Boolean, now: Long) {
        if (!good) {
            persistThrottled(now)
            return
        }
        session = session.copy(checkSawGood = true, checkGoodFixes = session.checkGoodFixes + 1)
        val s = session
        val sharp = fix.acc != null && fix.acc <= t.goodFixAccuracyM
        val spot = s.ref ?: s.lastFix
        if (spot == null) {
            session = s.copy(ref = fix)
            if (sharp) endCheck(now)
            return
        }
        val far = beyondRadius(spot, fix)
        val k = if (far) s.beyond + 1 else 0
        if (speedMove(fix) || (sharp && far) || k >= Rules.MOVE_CONFIRM_FIXES) {
            session = s.copy(ref = fix, beyond = 0)
            enterRiding("Moving again")
            return
        }
        session = s.copy(beyond = k)
        // After a motion signal the rider may just be starting off (a car pulling out of its
        // spot): don't settle on the first near fix, give the move a few seconds to show.
        val settled = !s.checkByMotion ||
            (now - s.checkStartedAt >= Rules.MOTION_CHECK_MIN_MS && s.checkGoodFixes >= Rules.MOTION_CHECK_MIN_FIXES)
        if (sharp && settled) endCheck(now) else persistThrottled(now)
    }

    /**
     * A check ended (a sharp fix showed the rider still there, or gps_window_s
     * ran out). The next gap doubles while the rider stays put, up to
     * paused_check_max_s; it stays at the minimum while the pause is not yet
     * confirmed by a fix (a gondola cabin), unless a steady barometer says the
     * phone is not climbing or descending (a lodge).
     */
    private fun endCheck(now: Long) {
        val s = session
        val pNow = pressureNow
        val pPrev = s.checkPressure
        val climbing = pNow != null && pPrev != null && abs(pNow - pPrev) >= Rules.PRESSURE_MOTION_HPA
        val doubled = min(max(s.checkGapS, t.pausedCheckMinS) * 2, t.pausedCheckMaxS)
        val (gap, why) = when {
            s.checkByMotion -> t.pausedCheckMinS to "moved a little, looking again soon"
            s.checkSawGood -> doubled to "still in the same spot"
            climbing -> t.pausedCheckMinS to "no fix, but the barometer moved"
            // No barometer to tell a gondola from a lodge: stay frequent for a while, then back off
            // so a phone sitting indoors doesn't keep GPS on half the lunch.
            s.pausedNoFix && (pNow == null || pPrev == null) && s.fixlessChecks + 1 <= Rules.FIXLESS_MIN_CHECKS ->
                t.pausedCheckMinS to "no fix yet"
            else -> doubled to "no fix, barometer steady"
        }
        session = s.copy(
            checking = false,
            checkSawGood = false,
            checkByMotion = false,
            beyond = 0,
            checkGapS = gap,
            nextCheckAt = now + gap * 1000,
            lastCheckEndAt = now,
            pausedNoFix = s.pausedNoFix && !s.checkSawGood,
            fixlessChecks = if (s.checkSawGood) 0 else s.fixlessChecks + 1,
            checkPressure = pNow ?: pPrev,
        )
        ports.log("Paused check done: $why; next in $gap s")
        ports.gps(false, 0)
        ports.motion(true)
        sendLive(now, force = true) // so the map knows the phone is alive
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
            checking = false,
            checkSawGood = false,
            beyond = 0,
            pausedNoFix = false,
        )
        ports.log("Riding: $reason")
        ports.motion(false)
        ports.gps(true, interval())
        announce()
        sendLive(now, force = true)
        persist()
    }

    private fun enterPaused(now: Long) {
        val s = session
        val noFix = now - s.lastGoodFixAt >= t.pauseAfterStillS * 1000
        val span = if (t.pauseAfterStillS % 60 == 0L) "${t.pauseAfterStillS / 60} min" else "${t.pauseAfterStillS} s"
        val reason = if (noFix) {
            "Lost your location for $span. Picks up again when you move."
        } else {
            "No movement for $span. Picks up again when you move."
        }
        session = s.copy(
            state = TrackerState.PAUSED,
            reason = reason,
            since = now,
            checking = false,
            checkSawGood = false,
            beyond = 0,
            pausedNoFix = noFix,
            fixlessChecks = 0,
            checkGapS = t.pausedCheckMinS,
            nextCheckAt = now + t.pausedCheckMinS * 1000,
            lastCheckEndAt = 0,
            checkPressure = pressureNow,
        )
        ports.log(if (noFix) "Paused: no good fix for ${t.pauseAfterStillS} s" else "Paused: no movement for ${t.pauseAfterStillS} s")
        ports.gps(false, 0)
        ports.motion(true)
        announce()
        sendLive(now, force = true)
        persist()
    }

    private fun stop(reason: StopReason) {
        val now = clock.now()
        val s = session
        // A day-over noticed late is reported at the day-over moment.
        val endedAt = if (reason == StopReason.DAY_OVER && s.dayOverAt in 1 until now) s.dayOverAt else now
        val place = resort?.name ?: s.resortName.ifBlank { "the resort" }
        val (screen, title, text) = when (reason) {
            StopReason.BOUNDARY -> Triple(
                "You left $place",
                "Tracking ended: you left $place",
                "Still skiing? Open Corduroy and tap START.",
            )
            StopReason.DAY_OVER -> Triple(
                "Lifts are closed for today",
                "Tracking ended for today",
                "Lifts are closed at $place. See you tomorrow.",
            )
            StopReason.USER -> Triple("You tapped STOP", "", "")
            StopReason.LOW_BATTERY -> Triple(
                "Battery at ${t.batteryStopPct}% or less",
                "Tracking ended: battery at ${t.batteryStopPct}% or less",
                "Charge your phone, then tap START to keep going.",
            )
        }
        session = s.copy(
            state = TrackerState.STOPPED,
            stopReason = reason,
            reason = screen,
            since = endedAt,
            checking = false,
            outsideSince = null,
            outsideConfirmed = false,
            fault = null,
        )
        ports.log("Stopped: ${reason.wire}")
        ports.gps(false, 0)
        ports.motion(false)
        announce(at = endedAt)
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
        if (out != null && s.outsideConfirmed && now - out >= t.outsideStopS * 1000) {
            stop(StopReason.BOUNDARY); return true
        }
        val b = battery.read()
        if (b != null && !b.charging && b.percent <= t.batteryStopPct) {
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

    private fun announce(at: Long = clock.now(), fault: TrackerFault? = null) {
        val s = session
        ports.event(
            StateEvent(
                id = ports.newId(),
                t = at,
                state = s.state,
                reason = if (s.state == TrackerState.STOPPED) s.stopReason else null,
                lowPower = s.lowPower,
                fault = fault,
                resortId = s.resortId,
            ),
        )
    }

    private fun sendLive(now: Long, force: Boolean = false) {
        val s = session
        if (!force && (s.state != TrackerState.RIDING || now - s.lastLiveAt < t.liveIntervalS * 1000)) return
        // Riding: the latest inside fix. Paused or stopped: only if younger than stale_after_s.
        val fix = if (s.state == TrackerState.RIDING) s.lastFix else s.lastFix?.takeIf { now - s.lastFixAt <= t.staleAfterS * 1000 }
        if (s.state == TrackerState.RIDING && fix == null) return // contract: riding needs a fix
        val batt = (battery.read()?.percent ?: s.lastBattery)?.coerceIn(0, 100)
        if (batt == null) {
            ports.log("Live update skipped: battery level unknown")
            return
        }
        ports.live(
            LivePing(
                t = now,
                batt = batt,
                state = s.state,
                reason = if (s.state == TrackerState.STOPPED) s.stopReason else null,
                lowPower = s.lowPower,
                fix = fix,
                fault = if (s.state.active) s.fault else null,
                resortId = s.resortId,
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

    /** Earliest time a rule could fire, so the phone wakes for it; never later than watchdog_s. */
    private fun schedule() {
        val s = session
        if (!s.state.active) {
            ports.wakeAt(null); return
        }
        val now = clock.now()
        val times = mutableListOf(now + t.watchdogS * 1000)
        if (s.dayOverAt > 0) times += s.dayOverAt
        val out = s.outsideSince
        if (out != null && s.outsideConfirmed) times += out + t.outsideStopS * 1000
        when (s.state) {
            TrackerState.RIDING -> {
                times += s.lastMoveAt + t.pauseAfterStillS * 1000
                if (s.lastFix != null) times += s.lastLiveAt + t.liveIntervalS * 1000
            }
            TrackerState.PAUSED -> times += if (s.checking) s.checkStartedAt + t.gpsWindowS * 1000 else s.nextCheckAt
            else -> Unit
        }
        ports.wakeAt(times.min())
    }

    companion object {
        fun distanceText(m: Double): String =
            if (m < 1000) "${(m / 10).toInt() * 10 + 10} m" else String.format(java.util.Locale.US, "%.1f km", m / 1000)
    }
}
