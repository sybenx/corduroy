package cc.aaro.corduroy.core

import kotlin.math.sqrt

/**
 * Finds jumps in accelerometer samples. In the air, rider and phone fall
 * together, so the phone feels almost no acceleration; the landing ends it
 * with a jolt. Airtime is how long that free fall lasted.
 *
 * Reports every free fall between [MIN_REPORT_MS] and [MAX_AIRTIME_MS]; the
 * caller applies the contract's `jump_min_airtime_ms`. Raw samples are never
 * stored or sent.
 */
class JumpDetector(private val onJump: (takeoffMs: Long, airtimeMs: Long) -> Unit) {

    companion object {
        /** Below this the phone is in free fall (about 0.4 g). */
        const val FREE_FALL_MPS2 = 4.0

        /** Brief blips above the threshold mid-air (a flailing arm) are allowed this long. */
        const val BLIP_MS = 60L

        /** Shorter falls are noise; longer ones are a dropped or thrown phone, not a jump. */
        const val MIN_REPORT_MS = 100L
        const val MAX_AIRTIME_MS = 3000L
    }

    private var fallStart = -1L
    private var lastLow = -1L

    /** One sample: wall-clock ms and acceleration in m/s^2 (gravity included). */
    fun onSample(tMs: Long, x: Float, y: Float, z: Float) {
        val mag = sqrt((x * x + y * y + z * z).toDouble())
        if (mag < FREE_FALL_MPS2) {
            if (fallStart < 0) fallStart = tMs
            lastLow = tMs
            return
        }
        if (fallStart < 0) return
        if (tMs - lastLow <= BLIP_MS && mag < 2 * 9.81) return // a blip, still in the air
        val air = lastLow - fallStart
        val takeoff = fallStart
        fallStart = -1
        lastLow = -1
        if (air in MIN_REPORT_MS..MAX_AIRTIME_MS) onJump(takeoff, air)
    }

    fun reset() {
        fallStart = -1
        lastLow = -1
    }
}
