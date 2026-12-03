package cc.aaro.corduroy.core

/**
 * Contract 0.5.2, "Uploads": track points, events and photo previews go up
 * as they are recorded, over any network (a ski day of track is a megabyte
 * or two). Only full-size photos and videos wait for wifi, unless the
 * rider's one cell toggle ("Upload photos and videos over cell") is on.
 */
object UploadRules {
    /** While tracking, points go up at least this often (or sooner, every batch_max_points). */
    const val TRACK_FLUSH_MS = 5 * 60_000L

    /** Track batches, events and previews never wait for wifi, whatever the toggle says. */
    @Suppress("UNUSED_PARAMETER")
    fun trackNeedsWifi(cellToggle: Boolean): Boolean = false

    /** Full-size originals wait for wifi unless the rider turned the cell toggle on. */
    fun originalsNeedWifi(cellToggle: Boolean): Boolean = !cellToggle

    /** Time to send the points recorded since the last upload. */
    fun flushDue(pointsSince: Int, msSince: Long, batchMaxPoints: Int): Boolean =
        pointsSince > 0 && (pointsSince >= batchMaxPoints || msSince >= TRACK_FLUSH_MS)
}
