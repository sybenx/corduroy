package cc.aaro.corduroy.media

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Size
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.HttpResult
import cc.aaro.corduroy.data.MediaRow
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDao
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.upload.Uploads
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/** Turning a photo or video into what the contract's media upload needs. */
object MediaPrep {
    private const val PREVIEW_PX = 1280

    fun previewFile(c: Context, id: String) = File(File(c.filesDir, "media").apply { mkdirs() }, "$id-preview.jpg")

    /** A small JPEG (a poster frame for video). Throws when the item is gone. */
    fun makePreview(c: Context, row: MediaRow): File {
        val uri = Uri.parse(row.storeUri)
        val bmp: Bitmap = if (Build.VERSION.SDK_INT >= 29) {
            c.contentResolver.loadThumbnail(uri, Size(PREVIEW_PX, PREVIEW_PX), null)
        } else if (row.kind == "video") {
            val r = MediaMetadataRetriever()
            try {
                r.setDataSource(c, uri)
                r.getFrameAtTime(0) ?: error("no frame")
            } finally {
                r.release()
            }
        } else {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            c.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
            var sample = 1
            while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= PREVIEW_PX) sample *= 2
            c.contentResolver.openInputStream(uri)?.use {
                BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample })
            } ?: error("cannot decode")
        }
        val f = previewFile(c, row.id)
        f.outputStream().use { bmp.compress(Bitmap.CompressFormat.JPEG, 82, it) }
        return f
    }

    fun sha256(input: InputStream): Pair<Long, String> {
        val md = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(256 * 1024)
        var total = 0L
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            md.update(buf, 0, n)
            total += n
        }
        return total to md.digest().joinToString("") { "%02x".format(it) }
    }

    /**
     * Where it was taken, from the file itself (EXIF for photos, the video's
     * location tag). Null when absent, or when it is outside the resort area
     * plus buffer: then the server places it from the track instead.
     */
    fun position(c: Context, row: MediaRow): Pair<Double, Double>? {
        var uri = Uri.parse(row.storeUri)
        if (Build.VERSION.SDK_INT >= 29 &&
            ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_MEDIA_LOCATION) == PackageManager.PERMISSION_GRANTED
        ) {
            uri = MediaStore.setRequireOriginal(uri)
        }
        val pos = runCatching {
            if (row.kind == "photo") {
                c.contentResolver.openInputStream(uri)?.use { s ->
                    val out = FloatArray(2)
                    if (ExifInterface(s).getLatLong(out)) out[0].toDouble() to out[1].toDouble() else null
                }
            } else {
                val r = MediaMetadataRetriever()
                try {
                    r.setDataSource(c, uri)
                    parseIso6709(r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_LOCATION))
                } finally {
                    r.release()
                }
            }
        }.getOrNull() ?: return null
        if (pos.first == 0.0 && pos.second == 0.0) return null
        val cfg = Prefs(c).config() ?: return null
        val area = cfg.area ?: return null
        val past = area.distanceOutsideM(pos.first, pos.second) - (cfg.trip?.bufferM ?: 0.0)
        return if (past <= 0) pos else null
    }

    /** "+45.1000-115.2000/" style. */
    fun parseIso6709(s: String?): Pair<Double, Double>? {
        val m = Regex("^([+-]\\d+(?:\\.\\d+)?)([+-]\\d+(?:\\.\\d+)?)").find(s ?: return null) ?: return null
        return m.groupValues[1].toDouble() to m.groupValues[2].toDouble()
    }

    /** The contract's `MediaCreate` for [row]; the original is declared once its size and hash are known. */
    fun createBody(row: MediaRow): JSONObject = JSONObject().apply {
        put("id", row.id)
        put("kind", row.kind)
        put("taken_at", row.takenAt)
        if (row.lat != null && row.lon != null) {
            put("lat", row.lat)
            put("lon", row.lon)
        }
        if (row.kind == "video") row.durationMs?.let { put("duration_ms", it) }
        row.width?.let { put("width", it) }
        row.height?.let { put("height", it) }
        row.fileName?.let { put("file_name", it) }
        put("preview", JSONObject().put("bytes", row.previewBytes).put("mime", "image/jpeg").put("sha256", row.previewSha))
        if (row.originalSha != null && row.originalBytes > 0) {
            put("original", JSONObject().put("bytes", row.originalBytes).put("mime", row.mime).put("sha256", row.originalSha))
        }
    }
}

/**
 * Sends one variant in chunks of at most max_chunk_bytes, resuming from
 * whatever the server already has. [open] returns a stream positioned at the
 * given offset.
 */
private class ChunkSender(private val api: Api, private val chunk: Int) {
    sealed class Outcome {
        data object Done : Outcome()
        data object Redeclare : Outcome()
        data class Retry(val why: String) : Outcome()
    }

    fun send(id: String, variant: String, startOffset: Long, size: Long, open: (Long) -> InputStream): Outcome {
        var offset = startOffset
        val buf = ByteArray(chunk)
        var guard = 0
        while (offset < size && guard++ < 10_000) {
            val n = open(offset).use { s -> readFully(s, buf, minOf(chunk.toLong(), size - offset).toInt()) }
            if (n <= 0) return Outcome.Retry("file ended early")
            val r = api.mediaChunk(id, variant, offset, buf, n)
            when {
                r.code == 200 -> offset = r.header("Upload-Offset")?.toLongOrNull() ?: (offset + n)
                r.code == 409 -> offset = r.header("Upload-Offset")?.toLongOrNull() ?: return Outcome.Retry("offset unknown")
                r.code == 422 -> offset = 0 // checksum mismatch: the server reset this variant
                r.code == 404 -> return Outcome.Redeclare
                else -> return Outcome.Retry("HTTP ${r.code} ${r.errorCode() ?: ""}")
            }
        }
        return if (offset >= size) Outcome.Done else Outcome.Retry("stopped at $offset of $size")
    }

    private fun readFully(s: InputStream, buf: ByteArray, len: Int): Int {
        var got = 0
        while (got < len) {
            val n = s.read(buf, got, len - got)
            if (n < 0) break
            got += n
        }
        return got
    }
}

private fun InputStream.skipFully(n: Long): InputStream {
    var left = n
    while (left > 0) {
        val s = skip(left)
        if (s <= 0) {
            if (read() < 0) break
            left--
        } else {
            left -= s
        }
    }
    return this
}

/** Status of one variant from a `MediaUpload` answer. */
private fun status(r: HttpResult, variant: String): Pair<Long, Boolean>? = runCatching {
    val v = r.json().optJSONObject(variant) ?: return null
    v.getLong("offset") to v.getBoolean("complete")
}.getOrNull()

/** Previews first, on any network: the map shows a photo as soon as its preview lands. */
class MediaPreviewWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext
        DebugLog.init(c)
        val prefs = Prefs(c)
        val token = prefs.token ?: return Result.success()
        val dao = TrackDb.get(c).dao()
        val api = Api(prefs.server, token)
        val chunk = (prefs.config()?.tunables?.maxChunkBytes ?: 8_388_608L).coerceAtMost(8_388_608L).toInt()
        var retry = false
        for (start in dao.mediaNeedingPreview()) {
            var row = start
            try {
                if (!row.positionRead) {
                    val pos = MediaPrep.position(c, row)
                    row = row.copy(lat = pos?.first, lon = pos?.second, positionRead = true)
                    dao.updateMedia(row)
                }
                val file = row.previewPath?.let(::File)
                if (file == null || !file.exists() || row.previewSha == null) {
                    val f = MediaPrep.makePreview(c, row)
                    val (bytes, sha) = f.inputStream().use(MediaPrep::sha256)
                    row = row.copy(previewPath = f.path, previewBytes = bytes, previewSha = sha)
                    dao.updateMedia(row)
                }
            } catch (e: Exception) {
                DebugLog.log("Photo ${row.id.take(8)} can't be read (${e.javaClass.simpleName}); skipping it")
                dao.updateMedia(row.copy(dropped = true, note = "unreadable"))
                continue
            }
            when (val o = uploadPreview(api, dao, prefs, row, chunk)) {
                null -> Unit
                else -> {
                    DebugLog.log("Photo ${row.id.take(8)} preview: $o")
                    retry = true
                }
            }
        }
        Uploads.kickMediaOriginals(c)
        return if (retry) Result.retry() else Result.success()
    }

    /** Null when done or dropped; otherwise why it should be retried. */
    private fun uploadPreview(api: Api, dao: TrackDao, prefs: Prefs, row: MediaRow, chunk: Int): String? {
        repeat(2) {
            val r = api.createMedia(MediaPrep.createBody(row))
            when (r.code) {
                200 -> Unit
                401 -> {
                    prefs.needsJoin = true
                    return "not signed in"
                }
                409, 422 -> {
                    DebugLog.log("Photo ${row.id.take(8)} refused for good: ${r.errorCode()}")
                    dao.updateMedia(row.copy(dropped = true, note = r.errorCode()))
                    return null
                }
                else -> return "HTTP ${r.code}"
            }
            val (offset, complete) = status(r, "preview") ?: return "unreadable answer"
            val outcome = if (complete) {
                ChunkSender.Outcome.Done
            } else {
                ChunkSender(api, chunk).send(row.id, "preview", offset, row.previewBytes) { at ->
                    File(row.previewPath!!).inputStream().skipFully(at)
                }
            }
            when (outcome) {
                ChunkSender.Outcome.Done -> {
                    dao.updateMedia(row.copy(previewDone = true))
                    DebugLog.log("Photo ${row.id.take(8)} preview uploaded")
                    return null
                }
                ChunkSender.Outcome.Redeclare -> Unit // declare again and resend
                is ChunkSender.Outcome.Retry -> return outcome.why
            }
        }
        return "kept losing the upload"
    }
}

/** Originals on wifi, or on any network when the rider allows cell uploads. */
class MediaOriginalWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext
        DebugLog.init(c)
        val prefs = Prefs(c)
        val token = prefs.token ?: return Result.success()
        val dao = TrackDb.get(c).dao()
        val api = Api(prefs.server, token)
        val chunk = (prefs.config()?.tunables?.maxChunkBytes ?: 8_388_608L).coerceAtMost(8_388_608L).toInt()
        var retry = false
        for (start in dao.mediaNeedingOriginal()) {
            var row = start
            val uri = Uri.parse(row.storeUri)
            try {
                if (row.originalSha == null) {
                    val (bytes, sha) = c.contentResolver.openInputStream(uri)?.use(MediaPrep::sha256) ?: error("gone")
                    row = row.copy(originalBytes = bytes, originalSha = sha)
                    dao.updateMedia(row)
                }
            } catch (e: Exception) {
                DebugLog.log("Original ${row.id.take(8)} can't be read (${e.javaClass.simpleName}); keeping only the preview")
                dao.updateMedia(row.copy(dropped = true, note = "original unreadable"))
                continue
            }
            val r = api.createMedia(MediaPrep.createBody(row))
            when (r.code) {
                200 -> Unit
                401 -> {
                    prefs.needsJoin = true
                    retry = true
                    continue
                }
                409, 422 -> {
                    DebugLog.log("Original ${row.id.take(8)} refused for good: ${r.errorCode()}")
                    dao.updateMedia(row.copy(dropped = true, note = r.errorCode()))
                    continue
                }
                else -> {
                    retry = true
                    continue
                }
            }
            val (offset, complete) = status(r, "original") ?: run { retry = true; null } ?: continue
            val outcome = if (complete) {
                ChunkSender.Outcome.Done
            } else {
                try {
                    ChunkSender(api, chunk).send(row.id, "original", offset, row.originalBytes) { at ->
                        (c.contentResolver.openInputStream(uri) ?: error("gone")).skipFully(at)
                    }
                } catch (e: Exception) {
                    ChunkSender.Outcome.Retry(Api.problem(e))
                }
            }
            when (outcome) {
                ChunkSender.Outcome.Done -> {
                    dao.updateMedia(row.copy(originalDone = true))
                    row.previewPath?.let { File(it).delete() }
                    DebugLog.log("Original ${row.id.take(8)} uploaded (${row.originalBytes / 1024} KB)")
                }
                else -> {
                    DebugLog.log("Original ${row.id.take(8)}: $outcome")
                    retry = true
                }
            }
        }
        return if (retry) Result.retry() else Result.success()
    }
}
