package cc.aaro.corduroy.log

import android.content.Context
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * A small rolling log the rider can share after a ski day: two files of up to
 * 256 KB each, so it never grows past half a megabyte.
 */
object DebugLog {
    private const val MAX = 256 * 1024
    private var dir: File? = null
    private val fmt = SimpleDateFormat("MM-dd HH:mm:ss.SSS", Locale.US)
    private val utc = SimpleDateFormat("HH:mm:ss", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }

    fun init(context: Context) {
        dir = context.filesDir
    }

    @Synchronized
    fun log(msg: String) {
        Log.i("Corduroy", msg)
        val d = dir ?: return
        val now = Date()
        val line = "${fmt.format(now)} (${utc.format(now)}Z) $msg\n"
        try {
            val f = File(d, "debug.log")
            if (f.length() > MAX) {
                val old = File(d, "debug.log.1")
                old.delete()
                f.renameTo(old)
            }
            File(d, "debug.log").appendText(line)
        } catch (_: Exception) {
        }
    }

    /** Both files, oldest first. */
    @Synchronized
    fun text(): String {
        val d = dir ?: return ""
        return listOf("debug.log.1", "debug.log").map { File(d, it) }.filter { it.exists() }
            .joinToString("") { it.readText() }
    }

    fun tail(lines: Int): List<String> = text().lineSequence().filter { it.isNotBlank() }.toList().takeLast(lines)
}
