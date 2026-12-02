package cc.aaro.corduroy.core

/**
 * Contract 0.3.4, "Photos and videos": only what the rider took with this
 * phone's camera while tracking; an item located outside boundary plus
 * buffer is skipped entirely; one without a location goes without one;
 * originals are prepared only when they may be sent, one at a time, never
 * filling the phone. Pure, so each rule has a test.
 */
object MediaRules {

    /** Places on the phone that hold other apps' pictures, never the camera's own. */
    private val notCamera = listOf(
        "screenshot", "screen_record", "screenrecord", "screen recordings",
        "whatsapp", "telegram", "signal", "messenger", "instagram", "snapchat", "facebook",
        "download", "/android/media/", "android/media/", "quick share", "nearby share", "bluetooth",
    )

    /**
     * Whether an item was taken with this phone's camera. [path] is the
     * MediaStore relative path (or the file path on old Android), [owner] the
     * app that created it (Android 11+, null when unknown), [cameraExif]
     * whether the file names the camera that took it (EXIF Make or Model);
     * null when not looked at yet.
     */
    fun fromThisCamera(path: String?, owner: String?, cameraExif: Boolean?): Boolean {
        val p = (path ?: "").lowercase()
        if (notCamera.any { it in p }) return false
        if (owner != null) return owner.lowercase().contains("camera")
        if (p.startsWith("dcim/") || p.contains("/dcim/")) return true
        return cameraExif == true
    }

    /** True when the camera check needs the file's EXIF to decide. */
    fun needsExif(path: String?, owner: String?, kind: String): Boolean {
        val p = (path ?: "").lowercase()
        return kind == "photo" && owner == null && notCamera.none { it in p } && !(p.startsWith("dcim/") || p.contains("/dcim/"))
    }

    sealed class Placement {
        /** Inside boundary plus buffer: send with its position. */
        data class With(val lat: Double, val lon: Double) : Placement()
        /** No location in the file: send without one; the server places it from the track. */
        data object Without : Placement()
        /** Located outside boundary plus buffer: never sent (the original would carry that location). */
        data object Skip : Placement()
    }

    fun placement(position: Pair<Double, Double>?, area: Area?, bufferM: Double): Placement {
        if (position == null) return Placement.Without
        val (lat, lon) = position
        if (area == null) return Placement.Skip // can't tell: keep it on the phone
        return if (area.distanceOutsideM(lat, lon) <= bufferM) Placement.With(lat, lon) else Placement.Skip
    }

    /** Originals are read for upload only on wifi, or on cell when the rider allows it. */
    fun mayPrepareOriginal(unmetered: Boolean, cellAllowed: Boolean): Boolean = unmetered || cellAllowed

    /** Keep at least this much free after writing anything for an upload. */
    const val MIN_FREE_BYTES = 500L * 1024 * 1024

    fun enoughSpace(usableBytes: Long, needBytes: Long): Boolean = usableBytes - needBytes >= MIN_FREE_BYTES
}
