package cc.aaro.corduroy.core

/**
 * Which tracker configs may be saved. While tracking, a config with no
 * usable resort must never replace the saved one, or a restart would bring
 * it back. (The session resort itself is saved with the session.)
 */
object ConfigRules {
    fun usable(cfg: TrackerConfig?): Boolean = cfg != null && cfg.resorts.any { it.usable }

    /** Anything may be saved while idle; while the tracker runs (recording or waiting) only a usable one. */
    fun mayPersist(running: Boolean, cfg: TrackerConfig?): Boolean = cfg != null && (!running || usable(cfg))
}
