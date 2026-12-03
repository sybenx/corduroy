package cc.aaro.corduroy.tracker

import android.app.ActivityManager
import android.content.Context
import android.os.BatteryManager
import android.os.Build
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.LivePing
import cc.aaro.corduroy.core.Preflight
import cc.aaro.corduroy.core.StateEvent
import cc.aaro.corduroy.core.TrackerFault
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.EventRow
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.upload.Uploads
import java.util.UUID
import java.util.concurrent.TimeUnit

/** Plain words for each fault, for the notification. */
fun faultText(f: TrackerFault): Pair<String, String> = when (f) {
    TrackerFault.LOCATION_OFF -> "Location is off" to "Corduroy can't record your runs. Tap to turn it back on."
    TrackerFault.NO_PERMISSION -> "Corduroy can't see your location" to "Tap to turn location back on for Corduroy."
    TrackerFault.APPROXIMATE_LOCATION -> "Corduroy needs your precise location" to "Tap to turn on Precise location for Corduroy."
    TrackerFault.BACKGROUND_RESTRICTED -> "Corduroy can't run in the background" to "Tap to let it keep recording when the screen is off."
    TrackerFault.RESTART_BLOCKED -> "Tracking is on hold" to "Your phone paused Corduroy. Tap to keep recording."
    TrackerFault.APP_CLOSED -> "Tracking stopped" to "Open Corduroy to keep recording."
}

/** Permission and settings checks against the real phone. */
object PhoneChecks {
    fun runBlocker(c: Context): TrackerFault? = Preflight.runBlocker(Health.hasLocation(c), Health.hasCoarse(c))

    fun backgroundBlocker(c: Context): TrackerFault? =
        Preflight.backgroundBlocker(Health.hasLocation(c), Health.hasCoarse(c), Health.hasBackground(c), Build.VERSION.SDK_INT)

    /** A fault that can exist while the tracker runs, or null. */
    fun runningFault(c: Context): TrackerFault? = when {
        !Health.locationOn(c) -> TrackerFault.LOCATION_OFF
        backgroundRestricted(c) -> TrackerFault.BACKGROUND_RESTRICTED
        else -> null
    }

    fun backgroundRestricted(c: Context): Boolean =
        Build.VERSION.SDK_INT >= 28 && (c.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).isBackgroundRestricted

    fun batteryPercent(c: Context): Int? {
        val bm = c.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        return bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).takeIf { it in 0..100 }
    }
}

/**
 * Tells the rider and the map that the phone can't record, when the tracker
 * itself cannot run to do it: a notification, a same-state `state` event with
 * the fault, and a live ping with it. Once per fault until tracking runs again.
 */
object FaultReporter {
    fun report(c: Context, fault: TrackerFault) {
        val prefs = Prefs(c)
        val s = prefs.session()
        val (title, text) = faultText(fault)
        Notifications.problem(c, title, text)
        if (!s.state.active || prefs.reportedFault == fault.wire) return
        prefs.reportedFault = fault.wire
        DebugLog.log("Can't record (${fault.wire}); telling the map")
        val req = OneTimeWorkRequestBuilder<FaultWorker>()
            .setInputData(workDataOf("fault" to fault.wire, "t" to System.currentTimeMillis()))
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        WorkManager.getInstance(c).enqueueUniqueWork("fault", ExistingWorkPolicy.REPLACE, req)
    }
}

class FaultWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        DebugLog.init(applicationContext)
        val fault = TrackerFault.fromWire(inputData.getString("fault")) ?: return Result.success()
        val at = inputData.getLong("t", System.currentTimeMillis())
        val prefs = Prefs(applicationContext)
        val token = prefs.token ?: return Result.success()
        val s = prefs.session()
        if (!s.state.active) return Result.success()
        val dao = TrackDb.get(applicationContext).dao()
        if (runAttemptCount == 0) {
            val e = StateEvent(UUID.randomUUID().toString(), at, s.state, null, s.lowPower, fault, s.resortId)
            runCatching { dao.insertEvent(EventRow(e.id, e.t, Json.event(e).toString())) }
            Uploads.kickEvents(applicationContext)
        }
        val now = System.currentTimeMillis()
        val stale = (prefs.config()?.tunables?.staleAfterS ?: 180) * 1000
        val batt = PhoneChecks.batteryPercent(applicationContext) ?: s.lastBattery ?: return Result.success()
        val ping = LivePing(
            t = now,
            batt = batt,
            state = s.state,
            reason = null,
            lowPower = s.lowPower,
            fix = s.lastFix?.takeIf { now - s.lastFixAt <= stale },
            fault = fault,
            resortId = s.resortId,
        )
        return try {
            val r = Api(prefs.server, token).live(Json.live(ping))
            if (r.ok || r.code in 400..499) Result.success() else Result.retry()
        } catch (e: Exception) {
            Result.retry()
        }
    }
}

/**
 * Second line behind the wake-up alarm: every 15 minutes, if tracking should
 * be on but the tracker has been quiet for watchdog_s, restart it, or tell the
 * rider it stopped.
 */
class WatchdogWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext
        DebugLog.init(c)
        val prefs = Prefs(c)
        if (!prefs.session().state.active || TrackerService.instance != null) return Result.success()
        val quiet = System.currentTimeMillis() - prefs.lastAliveAt
        val limit = (prefs.config()?.tunables?.watchdogS ?: 600) * 1000
        if (quiet < limit) return Result.success()
        DebugLog.log("Watchdog: tracker quiet for ${quiet / 1000} s")
        TrackerService.sendFromBackground(c, TrackerService.ACTION_RESUME)
        return Result.success()
    }

    companion object {
        fun schedule(c: Context) {
            val req = PeriodicWorkRequestBuilder<WatchdogWorker>(15, TimeUnit.MINUTES).build()
            WorkManager.getInstance(c).enqueueUniquePeriodicWork("watchdog", ExistingPeriodicWorkPolicy.KEEP, req)
        }
    }
}
