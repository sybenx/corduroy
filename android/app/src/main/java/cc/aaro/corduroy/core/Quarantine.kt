package cc.aaro.corduroy.core

/**
 * Points batches the server refused for good (413/422) are set aside on the
 * phone, tagged with the day it happened, so they don't block later batches.
 * They are tried again once a day (the server may have been fixed) with the
 * same batch id, so a retry never duplicates anything.
 */
object Quarantine {
    private const val PREFIX = "q:"

    /** UTC day number, for "once a day". */
    fun day(nowMs: Long): Long = Math.floorDiv(nowMs, 86_400_000L)

    fun tag(batchId: String, day: Long): String = "$PREFIX$day:$batchId"

    fun isTag(batchId: String?): Boolean = batchId?.startsWith(PREFIX) == true

    /**
     * The original batch id when [tag] was set aside before [today], else
     * null. Tags from 0.2.0 carry no day ("q:<id>") and are due at once.
     */
    fun dueForRetry(tag: String, today: Long): String? {
        if (!isTag(tag)) return null
        val rest = tag.removePrefix(PREFIX)
        val parts = rest.split(':', limit = 2)
        val day = parts[0].toLongOrNull()
        if (parts.size == 2 && day != null) return if (day < today) parts[1] else null
        return rest
    }
}
