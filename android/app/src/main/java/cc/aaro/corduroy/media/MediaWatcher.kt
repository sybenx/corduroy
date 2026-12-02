package cc.aaro.corduroy.media

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import cc.aaro.corduroy.data.MediaRow
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.upload.Uploads
import java.util.UUID
import kotlin.concurrent.thread

/**
 * Watches the phone's photo library while tracking and queues every photo
 * and video taken since START. Only items taken during the session are
 * picked up; nothing from before START or after STOP.
 */
class MediaWatcher(private val context: Context) {
    private val main = Handler(Looper.getMainLooper())
    private var sessionStart = 0L
    private var on = false

    private val observer = object : ContentObserver(main) {
        override fun onChange(selfChange: Boolean, uri: Uri?) {
            // Bursts of changes come in while a photo is saved: look once they settle.
            main.removeCallbacks(scanSoon)
            main.postDelayed(scanSoon, 2000)
        }
    }

    private val scanSoon = Runnable { scan() }

    fun start(sessionStartMs: Long) {
        if (!canRead(context)) {
            if (!on) DebugLog.log("Photos: no access, not watching")
            return
        }
        sessionStart = sessionStartMs
        if (!on) {
            on = true
            val cr = context.contentResolver
            cr.registerContentObserver(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true, observer)
            cr.registerContentObserver(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true, observer)
            DebugLog.log("Photos: watching for new photos and videos")
        }
        scan() // catch anything taken while the app was not running
    }

    fun stop() {
        if (!on) return
        on = false
        main.removeCallbacks(scanSoon)
        runCatching { context.contentResolver.unregisterContentObserver(observer) }
        scan(final = true)
    }

    private fun scan(final: Boolean = false) {
        val since = sessionStart
        if (since <= 0) return
        val until = System.currentTimeMillis()
        thread(name = "media-scan") {
            try {
                val dao = TrackDb.get(context).dao()
                val known = dao.knownMediaUris().toHashSet()
                var added = 0
                for (item in query(since, until)) {
                    if (item.storeUri in known) continue
                    if (dao.insertMedia(item) != -1L) added++
                }
                if (added > 0) {
                    DebugLog.log("Photos: $added new to share")
                    Uploads.kickMedia(context)
                } else if (final) {
                    Uploads.kickMedia(context)
                }
            } catch (e: Exception) {
                DebugLog.log("Photos: scan failed ${e.javaClass.simpleName} ${e.message}")
            }
        }
    }

    private fun query(since: Long, until: Long): List<MediaRow> {
        val out = mutableListOf<MediaRow>()
        val kinds = listOf(
            Triple("photo", MediaStore.Images.Media.EXTERNAL_CONTENT_URI, false),
            Triple("video", MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true),
        )
        for ((kind, base, video) in kinds) {
            val cols = mutableListOf(
                MediaStore.MediaColumns._ID,
                MediaStore.MediaColumns.DATE_ADDED,
                MediaStore.MediaColumns.DATE_TAKEN,
                MediaStore.MediaColumns.MIME_TYPE,
                MediaStore.MediaColumns.DISPLAY_NAME,
                MediaStore.MediaColumns.WIDTH,
                MediaStore.MediaColumns.HEIGHT,
                MediaStore.MediaColumns.SIZE,
            )
            if (video) cols += MediaStore.Video.VideoColumns.DURATION
            // DATE_ADDED is in seconds; take a minute of slack and filter on the taken time below.
            val sel = "${MediaStore.MediaColumns.DATE_ADDED} >= ?"
            val args = arrayOf(((since - 60_000) / 1000).toString())
            context.contentResolver.query(base, cols.toTypedArray(), sel, args, null)?.use { c ->
                val iId = c.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
                val iAdded = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED)
                val iTaken = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_TAKEN)
                val iMime = c.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE)
                val iName = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                val iW = c.getColumnIndexOrThrow(MediaStore.MediaColumns.WIDTH)
                val iH = c.getColumnIndexOrThrow(MediaStore.MediaColumns.HEIGHT)
                val iSize = c.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
                val iDur = if (video) c.getColumnIndexOrThrow(MediaStore.Video.VideoColumns.DURATION) else -1
                while (c.moveToNext()) {
                    val taken = if (c.isNull(iTaken) || c.getLong(iTaken) <= 0) c.getLong(iAdded) * 1000 else c.getLong(iTaken)
                    if (taken < since || taken > until + 60_000) continue
                    if (!c.isNull(iSize) && c.getLong(iSize) <= 0) continue // still being written
                    val uri = ContentUris.withAppendedId(base, c.getLong(iId))
                    out += MediaRow(
                        id = UUID.randomUUID().toString(),
                        storeUri = uri.toString(),
                        kind = kind,
                        takenAt = taken,
                        mime = c.getString(iMime) ?: if (video) "video/mp4" else "image/jpeg",
                        fileName = c.getString(iName),
                        width = if (c.isNull(iW)) null else c.getInt(iW).takeIf { it > 0 },
                        height = if (c.isNull(iH)) null else c.getInt(iH).takeIf { it > 0 },
                        durationMs = if (iDur >= 0 && !c.isNull(iDur)) c.getLong(iDur).takeIf { it > 0 } else null,
                    )
                }
            }
        }
        return out
    }

    companion object {
        /** Permissions to ask for, by Android version. */
        fun permissions(): Array<String> = when {
            Build.VERSION.SDK_INT >= 33 -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VIDEO,
                Manifest.permission.ACCESS_MEDIA_LOCATION,
            )
            Build.VERSION.SDK_INT >= 29 -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION)
            else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }

        fun canRead(c: Context): Boolean {
            fun has(p: String) = ContextCompat.checkSelfPermission(c, p) == PackageManager.PERMISSION_GRANTED
            return when {
                Build.VERSION.SDK_INT >= 34 -> has(Manifest.permission.READ_MEDIA_IMAGES) ||
                    has(Manifest.permission.READ_MEDIA_VIDEO) || has(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
                Build.VERSION.SDK_INT >= 33 -> has(Manifest.permission.READ_MEDIA_IMAGES) || has(Manifest.permission.READ_MEDIA_VIDEO)
                else -> has(Manifest.permission.READ_EXTERNAL_STORAGE)
            }
        }
    }
}
