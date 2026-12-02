package cc.aaro.corduroy.core

/**
 * Whether the tracker may run, from the phone's permissions. Pure so it can
 * be tested; the Android side feeds it the real permission states.
 */
object Preflight {
    /** Blocks any run, foreground or background: no fine location. */
    fun runBlocker(fine: Boolean, coarse: Boolean): TrackerFault? = when {
        fine -> null
        coarse -> TrackerFault.APPROXIMATE_LOCATION
        else -> TrackerFault.NO_PERMISSION
    }

    /**
     * Blocks a restart from the background (boot, wake-up alarm, watchdog).
     * From Android 14 a location service started in the background also needs
     * "Allow all the time"; starting it anyway would crash instead of tracking.
     */
    fun backgroundBlocker(fine: Boolean, coarse: Boolean, background: Boolean, sdk: Int): TrackerFault? =
        runBlocker(fine, coarse) ?: if (sdk >= 34 && !background) TrackerFault.RESTART_BLOCKED else null
}
