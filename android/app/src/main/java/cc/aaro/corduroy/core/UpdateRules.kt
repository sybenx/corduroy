package cc.aaro.corduroy.core

import org.json.JSONObject
import java.io.InputStream
import java.security.MessageDigest

/**
 * The in-app updater's decisions (contract 0.6.2), free of Android so they
 * can be tested. The app asks `GET /api/app/android` on launch and about
 * every 6 hours, downloads a higher `version_code`, checks its sha256 and
 * hands it to the system installer, never in the middle of a run.
 */
object UpdateRules {
    const val CHECK_EVERY_HOURS = 6L

    /** Opening the app (from recent apps too) asks again, at most this often. */
    const val CHECK_ON_OPEN_MIN = 15L

    /**
     * The app came to the front: ask the server now? Yes if it hasn't asked
     * for [CHECK_ON_OPEN_MIN] minutes, never asked, or the clock went back.
     */
    fun checkOnOpen(nowMs: Long, lastCheckMs: Long): Boolean =
        lastCheckMs <= 0 || nowMs < lastCheckMs || nowMs - lastCheckMs >= CHECK_ON_OPEN_MIN * 60_000

    data class Release(val versionCode: Long, val versionName: String, val url: String, val bytes: Long, val sha256: String)

    enum class Status { UNKNOWN, UP_TO_DATE, UPDATING, WAITING_FOR_STOP, WAITING_FOR_CLOSE, NEEDS_TAP, FAILED }

    private val HEX64 = Regex("^[0-9a-f]{64}$")

    fun parse(json: String): Release {
        val o = JSONObject(json)
        return Release(
            versionCode = o.getLong("version_code"),
            versionName = o.optString("version_name"),
            url = o.getString("url"),
            bytes = o.optLong("bytes", 0),
            sha256 = o.getString("sha256"),
        )
    }

    /** Only a higher version code is an update. The same or an older one never installs. */
    fun isNewer(release: Release?, installedCode: Long): Boolean = release != null && release.versionCode > installedCode

    fun sha256Hex(input: InputStream): String {
        val md = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            md.update(buf, 0, n)
        }
        return hex(md.digest())
    }

    fun sha256Hex(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))

    fun hex(digest: ByteArray): String = digest.joinToString("") { "%02x".format(it) }

    /**
     * The downloaded file is the release only when its sha256 matches exactly
     * and, when the server gave one, its size. A malformed expected hash never
     * matches, so a broken release is never installed.
     */
    fun verified(actualSha: String, actualBytes: Long, release: Release): Boolean {
        val want = release.sha256.trim().lowercase()
        if (!HEX64.matches(want)) return false
        if (release.bytes > 0 && actualBytes != release.bytes) return false
        return actualSha.trim().lowercase() == want
    }

    /**
     * True when the downloaded app is signed like the installed one: the same
     * signers, or a rotated key whose history includes ours. The sets hold
     * each certificate's SHA-256 in hex. Unknown (empty) never matches.
     */
    fun sameSigner(installed: Set<String>, archive: Set<String>, archiveHistory: Set<String> = emptySet()): Boolean =
        installed.isNotEmpty() && archive.isNotEmpty() &&
            (archive == installed || (installed.size == 1 && installed.first() in archiveHistory))

    /**
     * A release this phone already found signed by another key. It is never
     * downloaded again; a fixed upload has a new hash and is tried as usual.
     */
    fun skipped(release: Release, skipCode: Long, skipSha: String?): Boolean =
        skipSha != null && release.versionCode == skipCode && release.sha256.trim().lowercase() == skipSha.trim().lowercase()

    /**
     * A screen of ours that opens something else (a picker, Settings, the
     * share sheet) also takes the app off the screen; that is not leaving.
     */
    const val OWN_LAUNCH_GRACE_MS = 3_000L

    /**
     * The app just left the screen: install the waiting update now? Only with
     * a newer download ready, nothing recording (or paused on a charger), and
     * when the rider left rather than opened something from the app.
     */
    fun installOnLeave(readyCode: Long, installedCode: Long, state: TrackerState, charging: Boolean, msSinceOwnLaunch: Long): Boolean =
        readyCode > installedCode && mayInstallNow(state, charging) && msSinceOwnLaunch >= OWN_LAUNCH_GRACE_MS

    /**
     * Never mid-run: install when nothing is recording or waiting, or while
     * paused on a charger. Not while waiting, even on a charger: that is the
     * drive up on a car charger, and the install would end the tracker.
     */
    fun mayInstallNow(state: TrackerState, charging: Boolean): Boolean =
        !state.running || (state == TrackerState.PAUSED && charging)

    /** Where to download from: the release URL, relative to the server address unless absolute. */
    fun resolve(server: String, url: String): String =
        if (url.startsWith("http://") || url.startsWith("https://")) url
        else server.trimEnd('/') + "/" + url.trimStart('/')

    /** The line in You, e.g. "Hesh 0.3.7 · Up to date". */
    fun statusLine(installedName: String, status: Status, newName: String?): String {
        val head = "Hesh $installedName"
        return statusTail(status, newName)?.let { "$head · $it" } ?: head
    }

    /** The part after "Hesh 0.4.0 · " (the bridge's `update_line`); null while nothing is known yet. */
    fun statusTail(status: Status, newName: String?): String? = when (status) {
        Status.UNKNOWN -> null
        Status.UP_TO_DATE -> "Up to date"
        Status.UPDATING -> "Updating…"
        Status.WAITING_FOR_STOP -> "${newName?.let { "Updates to $it" } ?: "Updates"} when you stop recording"
        Status.WAITING_FOR_CLOSE -> "${newName?.let { "Updates to $it" } ?: "Updates"} when you close the app"
        Status.NEEDS_TAP -> "An update is ready. Tap to install."
        Status.FAILED -> "Couldn't update. It tries again later."
    }
}
