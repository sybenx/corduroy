package cc.aaro.corduroy.core

/**
 * Which tracker configs a day can run on, and which may be saved. While
 * tracking, a config without a trip, an area, or a readable zone and closing
 * time must never replace the one the day started with: not in memory, and
 * not on disk either, or a restart would bring it back unguarded.
 */
object ConfigRules {
    fun usable(cfg: TrackerConfig?): Boolean {
        val trip = cfg?.trip ?: return false
        return cfg.area != null && DayRules.zone(trip.timezone) != null && DayRules.close(trip.liftsClose) != null
    }

    /** Anything may be saved while idle (it only feeds START's checks); while tracking only a usable one. */
    fun mayPersist(active: Boolean, cfg: TrackerConfig?): Boolean = cfg != null && (!active || usable(cfg))
}
