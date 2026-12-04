package cc.aaro.corduroy.update

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.R
import cc.aaro.corduroy.core.UpdateRules
import cc.aaro.corduroy.core.UpdateRules.Status
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.Notifications
import cc.aaro.corduroy.tracker.TrackerService
import cc.aaro.corduroy.ui.MainActivity
import kotlinx.coroutines.flow.MutableStateFlow
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * The app updates itself from the group's server (contract 0.6.2), so a
 * rider installs once and never downloads it again.
 *
 * On launch and about every 6 hours (any network) it asks
 * `GET /api/app/android`. A higher `version_code` is downloaded into app
 * storage, its sha256 checked, and handed to the system installer in a
 * PackageInstaller session. On Android 12+ the session asks for no user
 * action, so once Hesh may install apps, updates are silent. Until
 * then the rider sees one "An update is ready. Tap to install." note that
 * opens the switch and carries on.
 *
 * Never mid-run: while recording it waits for the stop, or for a charger
 * while paused. The tracker resumes after the update anyway (BootReceiver
 * handles MY_PACKAGE_REPLACED).
 */
object Updater {
    const val ACTION_INSTALL = "cc.aaro.corduroy.action.INSTALL_UPDATE"
    private const val ACTION_STATUS = "cc.aaro.corduroy.action.INSTALL_STATUS"
    private const val WORK_NOW = "update-now"
    private const val WORK_PERIODIC = "update-periodic"
    private const val WORK_INSTALL = "update-install"
    private const val ID_NOTE = 4

    data class View(val status: Status, val newName: String?)

    /** What the line behind the gear shows. */
    val view = MutableStateFlow(View(Status.UNKNOWN, null))

    /** True while one of the app's screens is showing: only then may the system's install question appear. */
    @Volatile var foreground = false

    @Volatile private var askedForPermission = false

    /** When a screen of ours last opened another app's screen (elapsedRealtime). */
    @Volatile var ownLaunchAt = 0L
    private val lock = Any()

    private fun store(c: Context) = c.getSharedPreferences("updater", Context.MODE_PRIVATE)
    private fun dir(c: Context) = File(c.filesDir, "update")
    private fun apk(c: Context, code: Long) = File(dir(c), "corduroy-$code.apk")

    /** From Application.onCreate: the last known state, minus an update that has since gone in. */
    fun load(context: Context) {
        val p = store(context)
        val ready = p.getLong("readyCode", 0)
        if (ready in 1..BuildConfig.VERSION_CODE.toLong()) {
            DebugLog.log("Now on ${BuildConfig.VERSION_NAME}: update done, download removed")
            forgetReady(context)
            p.edit().putString("status", Status.UP_TO_DATE.name).apply()
            NotificationManagerCompat.from(context).cancel(ID_NOTE)
        }
        var st = runCatching { Status.valueOf(p.getString("status", null) ?: "") }.getOrDefault(Status.UNKNOWN)
        if (st == Status.UPDATING) st = Status.UNKNOWN // a fresh process: whatever was underway has ended
        view.value = View(st, p.getString("readyName", null))
    }

    private fun set(context: Context, status: Status, newName: String? = view.value.newName) {
        store(context).edit().putString("status", status.name).apply()
        view.value = View(status, newName)
    }

    private fun forgetReady(context: Context) {
        store(context).edit().remove("readyCode").remove("readyName").remove("readySha").apply()
        dir(context).deleteRecursively()
    }

    // ---------------------------------------------------------------- scheduling

    private val anyNetwork = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    /** On launch: check now, and every 6 hours after. [again]: a new server address, ask it now. */
    fun start(context: Context, again: Boolean = false) {
        val wm = WorkManager.getInstance(context)
        store(context).edit().putLong("openCheckAt", System.currentTimeMillis()).apply()
        wm.enqueueUniquePeriodicWork(
            WORK_PERIODIC,
            ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<UpdateWorker>(UpdateRules.CHECK_EVERY_HOURS, TimeUnit.HOURS)
                .setInitialDelay(UpdateRules.CHECK_EVERY_HOURS, TimeUnit.HOURS)
                .setConstraints(anyNetwork)
                .build(),
        )
        wm.enqueueUniqueWork(
            WORK_NOW,
            if (again) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<UpdateWorker>()
                .setConstraints(anyNetwork)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
                .build(),
        )
    }

    /**
     * Tracking stopped: a waiting update installs in a couple of minutes,
     * after the day's last uploads have had their turn.
     */
    fun afterStop(context: Context) {
        if (store(context).getLong("readyCode", 0) <= BuildConfig.VERSION_CODE) return
        installSoon(context, delayMin = 2, needsCharger = false)
    }

    private fun installSoon(context: Context, delayMin: Long, needsCharger: Boolean) {
        val req = OneTimeWorkRequestBuilder<UpdateInstallWorker>()
            .setInitialDelay(delayMin, TimeUnit.MINUTES)
            .apply { if (needsCharger) setConstraints(Constraints.Builder().setRequiresCharging(true).build()) }
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(WORK_INSTALL, ExistingWorkPolicy.REPLACE, req)
    }

    // ---------------------------------------------------------------- check, download, install

    /** One check: ask the server, download a newer app, install it if the moment is right. False = try again soon. */
    fun check(context: Context): Boolean = synchronized(lock) { checkLocked(context) }

    private fun checkLocked(context: Context): Boolean {
        val server = Prefs(context).server
        val r = Api(server).androidRelease()
        if (r.code == 404) {
            if (store(context).getLong("readyCode", 0) > 0) forgetReady(context)
            set(context, Status.UP_TO_DATE, null)
            return true
        }
        if (!r.ok) {
            DebugLog.log("Update check: server answered ${r.code}")
            return false
        }
        val rel = UpdateRules.parse(r.body)
        if (!UpdateRules.isNewer(rel, BuildConfig.VERSION_CODE.toLong())) {
            if (store(context).getLong("readyCode", 0) > 0) forgetReady(context)
            set(context, Status.UP_TO_DATE, null)
            return true
        }
        val p = store(context)
        if (UpdateRules.skipped(rel, p.getLong("skipCode", 0), p.getString("skipSha", null))) {
            DebugLog.log("Update ${rel.versionName} (${rel.versionCode}) is signed by another key; not downloading it again")
            set(context, Status.FAILED, rel.versionName)
            return true
        }
        val have = p.getLong("readyCode", 0) == rel.versionCode &&
            p.getString("readySha", null) == rel.sha256.lowercase() && apk(context, rel.versionCode).exists()
        if (!have) {
            DebugLog.log("Update ${rel.versionName} (${rel.versionCode}) found: downloading ${rel.bytes / 1024} KB")
            set(context, Status.UPDATING, rel.versionName)
            forgetReady(context)
            if (!download(UpdateRules.resolve(server, rel.url), apk(context, rel.versionCode), rel)) {
                set(context, Status.FAILED, rel.versionName)
                return true // the next check (launch or 6 hours) tries again; no hammering on a bad file
            }
            if (signedLikeMe(context, apk(context, rel.versionCode)) == false) {
                skip(context, rel.versionCode, rel.versionName, rel.sha256)
                return true
            }
            p.edit().putLong("readyCode", rel.versionCode).putString("readyName", rel.versionName)
                .putString("readySha", rel.sha256.lowercase()).apply()
        }
        installLocked(context)
        return true
    }

    private fun download(url: String, dest: File, rel: UpdateRules.Release): Boolean {
        dest.parentFile?.mkdirs()
        val part = File(dest.path + ".part")
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            c.connectTimeout = 15_000
            c.readTimeout = 60_000
            c.setRequestProperty("User-Agent", "Corduroy-Android/${BuildConfig.VERSION_NAME}")
            if (c.responseCode != 200) {
                DebugLog.log("Update download: server answered ${c.responseCode}")
                return false
            }
            val md = MessageDigest.getInstance("SHA-256")
            var n = 0L
            c.inputStream.use { input ->
                part.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val k = input.read(buf)
                        if (k < 0) break
                        n += k
                        if (rel.bytes > 0 && n > rel.bytes) {
                            DebugLog.log("Update download is bigger than announced; discarded")
                            return false
                        }
                        md.update(buf, 0, k)
                        out.write(buf, 0, k)
                    }
                }
            }
            if (!UpdateRules.verified(UpdateRules.hex(md.digest()), n, rel)) {
                DebugLog.log("Update download did not match its sha256; discarded")
                return false
            }
            return part.renameTo(dest)
        } catch (e: Exception) {
            DebugLog.log("Update download failed: ${Api.problem(e)}")
            return false
        } finally {
            c.disconnect()
            part.delete()
        }
    }

    /**
     * Install the downloaded update if nothing is recording. Unless the rider
     * tapped Install ([asked]), it also waits until the app is not on screen,
     * so it never closes under their finger. True when it went to the installer.
     */
    fun installIfReady(context: Context, asked: Boolean = false): Boolean = synchronized(lock) { installLocked(context, asked) }

    private fun installLocked(context: Context, asked: Boolean = false): Boolean {
        val p = store(context)
        val code = p.getLong("readyCode", 0)
        if (code <= BuildConfig.VERSION_CODE) return false
        val name = p.getString("readyName", null)
        val file = apk(context, code)
        if (!file.exists()) {
            forgetReady(context)
            return false
        }
        val state = Prefs(context).session().state
        val charging = charging(context)
        if (TrackerService.instance != null && !state.running) {
            // START is still finding where you are, or the day is closing: look again in a bit.
            DebugLog.log("Update $name waits: the tracker is starting or finishing")
            installSoon(context, delayMin = 2, needsCharger = false)
            return false
        }
        if (!UpdateRules.mayInstallNow(state, charging)) {
            DebugLog.log("Update $name waits: the tracker is ${state.name.lowercase()}")
            set(context, Status.WAITING_FOR_STOP, name)
            if (!charging) installSoon(context, delayMin = 0, needsCharger = true) // paused on a charger counts too
            return false
        }
        if (!asked && foreground && context.packageManager.canRequestPackageInstalls()) {
            DebugLog.log("Update $name waits until the app is closed")
            set(context, Status.WAITING_FOR_CLOSE, name)
            installSoon(context, delayMin = 5, needsCharger = false)
            return false
        }
        if (!context.packageManager.canRequestPackageInstalls()) {
            DebugLog.log("Update $name is ready; Hesh needs the one-time install switch")
            set(context, Status.NEEDS_TAP, name)
            notifyTap(context, code)
            return false
        }
        if (p.getString("status", null) == Status.UPDATING.name &&
            System.currentTimeMillis() - p.getLong("committedAt", 0) < 120_000
        ) return true // already with the installer
        val sha = file.inputStream().use { UpdateRules.sha256Hex(it) }
        if (sha != p.getString("readySha", null)) {
            DebugLog.log("Update file changed on disk; downloading again next time")
            forgetReady(context)
            set(context, Status.FAILED, name)
            return false
        }
        if (signedLikeMe(context, file) == false) {
            skip(context, code, name, sha)
            return false
        }
        commit(context, file)
        set(context, Status.UPDATING, name)
        return true
    }

    /** A download signed by another key can never install: drop it and never fetch that build again. */
    private fun skip(context: Context, code: Long, name: String?, sha: String) {
        DebugLog.log("Update $name ($code) is signed by another key; skipped, and not downloaded again")
        forgetReady(context)
        store(context).edit().putLong("skipCode", code).putString("skipSha", sha.lowercase()).apply()
        set(context, Status.FAILED, name)
    }

    /**
     * Is [file] signed like the installed app? Null when the phone can't tell
     * (older Android may not read an archive's signers); then the system
     * installer has the last word.
     */
    private fun signedLikeMe(context: Context, file: File): Boolean? {
        return try {
            val pm = context.packageManager
            val mine = signers(pm.getPackageInfo(context.packageName, signingFlags())) ?: return null
            @Suppress("DEPRECATION")
            val theirs = signers(pm.getPackageArchiveInfo(file.path, signingFlags())) ?: return null
            UpdateRules.sameSigner(mine.first, theirs.first, theirs.second)
        } catch (e: Exception) {
            null
        }
    }

    @Suppress("DEPRECATION")
    private fun signingFlags() = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES

    /** (current signers, signing history) as certificate SHA-256 hex; null when unknown. */
    @Suppress("DEPRECATION")
    private fun signers(info: PackageInfo?): Pair<Set<String>, Set<String>>? {
        info ?: return null
        fun hex(s: Signature) = UpdateRules.sha256Hex(s.toByteArray())
        if (Build.VERSION.SDK_INT >= 28) {
            val si = info.signingInfo ?: return null
            val current = si.apkContentsSigners.orEmpty().map(::hex).toSet()
            val history = if (si.hasMultipleSigners()) emptySet() else si.signingCertificateHistory.orEmpty().map(::hex).toSet()
            return if (current.isEmpty()) null else current to history
        }
        val sigs = info.signatures.orEmpty().map(::hex).toSet()
        return if (sigs.isEmpty()) null else sigs to emptySet()
    }

    private fun charging(context: Context) = context.getSystemService(BatteryManager::class.java)?.isCharging == true

    private fun commit(context: Context, file: File) {
        val installer = context.packageManager.packageInstaller
        for (old in installer.mySessions) runCatching { installer.abandonSession(old.sessionId) }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            setSize(file.length())
            setInstallReason(PackageManager.INSTALL_REASON_USER)
            // Silent once Hesh is allowed to install (it updates itself).
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                file.inputStream().use { input ->
                    session.openWrite("corduroy.apk", 0, file.length()).use { out ->
                        input.copyTo(out, 64 * 1024)
                        session.fsync(out)
                    }
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val status = PendingIntent.getBroadcast(
                    context, id, Intent(context, UpdateReceiver::class.java).setAction(ACTION_STATUS), flags,
                )
                store(context).edit().putLong("committedAt", System.currentTimeMillis()).apply()
                session.commit(status.intentSender)
            }
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            throw e
        }
        DebugLog.log("Update handed to the system installer (session $id)")
    }

    /** The installer's answer. */
    fun onInstallStatus(context: Context, status: Int, message: String?, confirm: Intent?) {
        val code = store(context).getLong("readyCode", 0)
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                if (foreground && confirm != null) {
                    DebugLog.log("Update asks the rider once")
                    val shown = runCatching { context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }.isSuccess
                    if (shown) return
                }
                set(context, Status.NEEDS_TAP)
                notifyTap(context, code)
            }
            PackageInstaller.STATUS_SUCCESS -> {
                DebugLog.log("Update installed")
                set(context, Status.UP_TO_DATE, null)
            }
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                DebugLog.log("Update not confirmed; the row stays until it is")
                set(context, Status.NEEDS_TAP)
            }
            else -> {
                DebugLog.log("Update failed ($status): $message")
                if (status == PackageInstaller.STATUS_FAILURE_INVALID || status == PackageInstaller.STATUS_FAILURE_CONFLICT ||
                    status == PackageInstaller.STATUS_FAILURE_INCOMPATIBLE
                ) forgetReady(context)
                set(context, Status.FAILED)
            }
        }
    }

    // ---------------------------------------------------------------- the one tap

    private fun notifyTap(context: Context, code: Long) {
        val p = store(context)
        if (p.getLong("notifiedCode", 0) == code) return
        if (!Health.hasNotifications(context)) return
        val open = PendingIntent.getActivity(
            context,
            ID_NOTE,
            Intent(context, MainActivity::class.java).setAction(ACTION_INSTALL)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val note = NotificationCompat.Builder(context, Notifications.CH_UPDATES)
            .setSmallIcon(R.drawable.ic_stat_track)
            .setContentTitle("An update is ready.")
            .setContentText("Tap to install.")
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        runCatching { NotificationManagerCompat.from(context).notify(ID_NOTE, note) }
        p.edit().putLong("notifiedCode", code).apply()
    }

    /** "Tap to install", from the note or the row: the one-time switch if needed, else straight on. */
    fun onTap(context: Context) {
        NotificationManagerCompat.from(context).cancel(ID_NOTE)
        if (!context.packageManager.canRequestPackageInstalls()) {
            askedForPermission = true
            val i = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
            if (context !is Activity) i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            runCatching { context.startActivity(i) }.onFailure { DebugLog.log("Couldn't open the install switch: ${it.message}") }
            return
        }
        installInBackground(context)
    }

    /**
     * The app left the screen (Home, Back, another app, screen off): a
     * waiting update goes in now instead of at the next 5-minute look.
     */
    fun onLeftScreen(context: Context) {
        foreground = false
        val ready = store(context).getLong("readyCode", 0)
        if (ready <= BuildConfig.VERSION_CODE) return
        val since = android.os.SystemClock.elapsedRealtime() - ownLaunchAt
        val state = Prefs(context).session().state
        if (!UpdateRules.installOnLeave(ready, BuildConfig.VERSION_CODE.toLong(), state, charging(context), since)) return
        DebugLog.log("App left the screen: installing the waiting update now")
        installInBackground(context, asked = false)
    }

    /** A screen came up: back from the switch, carry on. */
    fun onResume(context: Context) {
        foreground = true
        // Opening the app from recent apps doesn't run onCreate (start), so ask
        // here too, at most every CHECK_ON_OPEN_MIN minutes. Nothing runs in between.
        val now = System.currentTimeMillis()
        if (UpdateRules.checkOnOpen(now, store(context).getLong("openCheckAt", 0))) {
            store(context).edit().putLong("openCheckAt", now).apply()
            DebugLog.log("App opened: asking the server for an update")
            WorkManager.getInstance(context).enqueueUniqueWork(
                WORK_NOW,
                ExistingWorkPolicy.KEEP,
                OneTimeWorkRequestBuilder<UpdateWorker>()
                    .setConstraints(anyNetwork)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
                    .build(),
            )
        }
        if (askedForPermission && context.packageManager.canRequestPackageInstalls()) {
            askedForPermission = false
            installInBackground(context)
        }
    }

    private fun installInBackground(context: Context, asked: Boolean = true) {
        val app = context.applicationContext
        thread(name = "update-install") {
            try {
                installIfReady(app, asked = asked)
            } catch (e: Exception) {
                DebugLog.log("Update install failed: ${Api.problem(e)}")
                set(app, Status.FAILED)
            }
        }
    }
}

class UpdateWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        DebugLog.init(applicationContext)
        return try {
            if (Updater.check(applicationContext) || runAttemptCount >= 3) Result.success() else Result.retry()
        } catch (e: Exception) {
            DebugLog.log("Update check failed: ${Api.problem(e)}")
            if (runAttemptCount >= 3) Result.success() else Result.retry()
        }
    }
}

/** Installs an update that was waiting for the stop or a charger. */
class UpdateInstallWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        DebugLog.init(applicationContext)
        try {
            Updater.installIfReady(applicationContext)
        } catch (e: Exception) {
            DebugLog.log("Update install failed: ${Api.problem(e)}")
        }
        return Result.success()
    }
}

class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        DebugLog.init(context)
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        val confirm = if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_INTENT)
        }
        Updater.onInstallStatus(context, status, message, confirm)
    }
}
