package cc.aaro.corduroy.core

/**
 * Pure Kotlin model of the tracker. Nothing in `core` touches Android, so the
 * whole state machine runs in plain JVM unit tests with a fake clock.
 */

enum class TrackerState(val wire: String?) {
    /** Never started, or a fresh install. A phone in Off sends nothing. */
    OFF(null),
    RIDING("riding"),
    PAUSED("paused"),
    STOPPED("stopped");

    val active: Boolean get() = this == RIDING || this == PAUSED
}

enum class StopReason(val wire: String) {
    BOUNDARY("boundary"),
    DAY_OVER("day_over"),
    USER("user"),
    LOW_BATTERY("low_battery");

    companion object {
        fun fromWire(s: String?): StopReason? = entries.firstOrNull { it.wire == s }
    }
}

/** One location fix. `t` is UTC ms. Optional values are null when the phone has none. */
data class Fix(
    val t: Long,
    val lat: Double,
    val lon: Double,
    val alt: Double? = null,
    val spd: Double? = null,
    val acc: Double? = null,
    /** Barometric pressure in hPa, when the phone has a barometer. */
    val p: Double? = null,
)

/**
 * Every timing and threshold the tracker uses. The first block mirrors the
 * contract's `Tunables` and always comes from the server. The second block is
 * not in contract 0.2.1 yet (see android/CONTRACT-REQUESTS.md): the server may
 * send them under the same names, otherwise these defaults apply.
 */
data class Tunables(
    val fixIntervalMs: Long = 1000,
    val pauseAfterStillS: Long = 120,
    val outsideStopS: Long = 300,
    val outsideMinAccuracyM: Double = 50.0,
    val dayOverAfterMin: Long = 90,
    val liveIntervalS: Long = 45,
    val staleAfterS: Long = 180,
    val batteryLowPct: Int = 20,
    val batteryLowFixIntervalMs: Long = 30000,
    val batteryStopPct: Int = 10,
    val jumpMinAirtimeMs: Long = 250,
    val batchMaxPoints: Int = 3600,
    val maxChunkBytes: Long = 8388608,
    // Not in the contract yet: local defaults, overridable by the server.
    /** Moving less than this (or the two fixes' accuracy, if larger) counts as still. */
    val stillRadiusM: Double = 25.0,
    /** While Paused, look with GPS this often in case the motion sensor missed a start. */
    val pausedProbeS: Long = 600,
    /** How long one Paused look may keep GPS on. */
    val probeWindowS: Long = 45,
)

/** The trip and resort the tracker runs against, from `/api/tracker/config`. */
data class TripInfo(
    val tripId: String,
    val resortName: String,
    /** IANA zone of the resort. */
    val timezone: String,
    /** HH:MM, resort local time. */
    val liftsClose: String,
    val bufferM: Double,
    /** Inclusive local dates, YYYY-MM-DD. */
    val startDate: String,
    val endDate: String,
)

data class TrackerConfig(
    val riderId: String,
    val serverTime: Long,
    val trip: TripInfo?,
    val area: Area?,
    val tunables: Tunables,
)

/** A live ping as the contract's `LivePing`. */
data class LivePing(
    val t: Long,
    val batt: Int,
    val state: TrackerState,
    val reason: StopReason?,
    val lowPower: Boolean,
    val fix: Fix?,
)

/** A `state` event as the contract's `EventIn`. */
data class StateEvent(
    val id: String,
    val t: Long,
    val state: TrackerState,
    val reason: StopReason?,
    val lowPower: Boolean,
)

data class Battery(val percent: Int, val charging: Boolean)

interface Clock {
    fun now(): Long
}

object SystemClock : Clock {
    override fun now(): Long = System.currentTimeMillis()
}

interface BatterySource {
    /** Latest reading, or null when unknown. */
    fun read(): Battery?
}
