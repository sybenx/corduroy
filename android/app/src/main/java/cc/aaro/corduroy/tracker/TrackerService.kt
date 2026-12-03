package cc.aaro.corduroy.tracker

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.Network
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import cc.aaro.corduroy.core.Battery
import cc.aaro.corduroy.core.ConfigRules
import cc.aaro.corduroy.core.BatterySource
import cc.aaro.corduroy.core.Fix
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.LivePing
import cc.aaro.corduroy.core.Session
import cc.aaro.corduroy.core.StartResult
import cc.aaro.corduroy.core.StateEvent
import cc.aaro.corduroy.core.StopReason
import cc.aaro.corduroy.core.SystemClock
import cc.aaro.corduroy.core.TrackerConfig
import cc.aaro.corduroy.core.TrackerFault
import cc.aaro.corduroy.core.TrackerMachine
import cc.aaro.corduroy.core.TrackerPorts
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.core.UploadRules
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.EventRow
import cc.aaro.corduroy.data.PointRow
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.media.MediaWatcher
import cc.aaro.corduroy.upload.Uploads
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.util.UUID
import kotlin.math.max

/**
 * The foreground service (type location) that runs the tracker all day.
 *
 * It starts from the START tap, while the app is on screen, and stays in the
 * foreground through Paused, so going back to Riding never needs a background
 * service start (which Android 12+ restricts). START_STICKY plus the saved
 * session bring it back after the system kills the process; the boot receiver,
 * the wake-up alarm (at least every watchdog_s) and the watchdog job bring it
 * back after a reboot or a long sleep, or tell the rider it can't.
 */
class TrackerService : Service(), TrackerPorts, BatterySource {

    companion object {
        const val ACTION_START = "cc.aaro.corduroy.action.START"
        const val ACTION_STOP = "cc.aaro.corduroy.action.STOP"
        const val ACTION_TICK = "cc.aaro.corduroy.action.TICK"
        const val ACTION_RESUME = "cc.aaro.corduroy.action.RESUME"
        const val ACTION_DEBUG_MOTION = "cc.aaro.corduroy.debug.MOTION"

        @Volatile
        var instance: TrackerService? = null
            private set

        /** From a foreground screen (a tap): always allowed. */
        fun send(context: Context, action: String) {
            val i = Intent(context, TrackerService::class.java).setAction(action)
            ContextCompat.startForegroundService(context, i)
        }

        /**
         * From the background (boot, alarm, watchdog). Checks first that
         * Android will let a location service start from the background; if
         * not, or if Android still refuses, the rider gets a notification and
         * the map gets a `fault` instead of a silent stop (or a crash).
         */
        fun sendFromBackground(context: Context, action: String) {
            PhoneChecks.backgroundBlocker(context)?.let {
                DebugLog.log("Can't restart tracking from the background: ${it.wire}")
                FaultReporter.report(context, it)
                return
            }
            try {
                ContextCompat.startForegroundService(context, Intent(context, TrackerService::class.java).setAction(action))
            } catch (e: Exception) {
                DebugLog.log("Could not restart tracking from the background: ${e.javaClass.simpleName} ${e.message}")
                FaultReporter.report(context, TrackerFault.RESTART_BLOCKED)
            }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val io = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var prefs: Prefs
    private lateinit var machine: TrackerMachine
    private lateinit var location: LocationEngine
    private lateinit var motion: MotionDetector
    private lateinit var baro: Barometer
    private lateinit var jumps: JumpSensor
    private lateinit var media: MediaWatcher
    private lateinit var ridingLock: PowerManager.WakeLock
    private lateinit var netLock: PowerManager.WakeLock
    private var ready = false
    private var starting = false
    private var battery: Battery? = null
    private var lastFixAt = 0L
    private var noFixLogged = false
    private var recordedSinceKick = 0
    private var lastFlushAt = System.currentTimeMillis()
    private var shownTitle = ""
    private var shownText = ""
    private var lastHeartbeat = 0L
    private var lastFaultCheck = 0L
    private var locationWasOn: Boolean? = null

    // ------------------------------------------------------------------ lifecycle

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        DebugLog.init(this)
        prefs = Prefs(this)
        machine = TrackerMachine(SystemClock, this, this)
        location = LocationEngine(this, ::onLocation)
        motion = MotionDetector(this) { main.post { machine.onMotion() } }
        baro = Barometer(this) { hPa -> main.post { if (ready) machine.onPressure(hPa) } }
        jumps = JumpSensor(
            this,
            params = { cc.aaro.corduroy.core.JumpParams.from(machine.config?.tunables ?: cc.aaro.corduroy.core.Tunables()) },
            onJump = { takeoff, airtime -> main.post { onJump(takeoff, airtime) } },
        )
        media = MediaWatcher(this)
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        ridingLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "corduroy:riding").apply { setReferenceCounted(false) }
        netLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "corduroy:net")

        battery = readBattery(registerReceiver(batteryReceiver, IntentFilter(Intent.ACTION_BATTERY_CHANGED)))
        locationWasOn = Health.locationOn(this)
        registerReceiver(providersReceiver, IntentFilter(LocationManager.PROVIDERS_CHANGED_ACTION))
        if (cc.aaro.corduroy.BuildConfig.DEBUG) {
            ContextCompat.registerReceiver(this, debugReceiver, IntentFilter(ACTION_DEBUG_MOTION), ContextCompat.RECEIVER_EXPORTED)
        }
        runCatching {
            (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).registerDefaultNetworkCallback(netCallback)
        }
        DebugLog.log(
            "Service created. Motion: ${motion.kind}. Barometer: ${if (baro.present) "yes" else "no"}. " +
                "Battery ${battery?.percent}%${if (battery?.charging == true) " charging" else ""}. " +
                "Background exemption: ${if (Health.batteryExempt(this)) "yes" else "NO"}" +
                if (PhoneChecks.backgroundRestricted(this)) ". Background RESTRICTED" else "",
        )
        main.post(ticker)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        DebugLog.log("Service command: ${action?.substringAfterLast('.') ?: "restart by Android"}")
        val blocker = PhoneChecks.runBlocker(this)
        if (blocker != null) {
            exitBlocked(blocker)
            return START_NOT_STICKY
        }
        if (!goForeground()) {
            exitBlocked(TrackerFault.RESTART_BLOCKED)
            return START_NOT_STICKY
        }
        when (action) {
            ACTION_START -> handleStart()
            ACTION_STOP -> {
                ensureMachine()
                if (machine.session.state.active) machine.stopByUser() else finishNow()
            }
            ACTION_TICK -> {
                ensureMachine()
                machine.tick()
                if (!machine.session.state.active) finishNow()
            }
            else -> {
                ensureMachine()
                if (!machine.session.state.active) finishNow() else afterActive()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        DebugLog.log("Service destroyed (state ${if (ready) machine.session.state else "not loaded"})")
        main.removeCallbacksAndMessages(null)
        location.stop()
        motion.disarm()
        baro.stop()
        jumps.stop()
        media.stop()
        if (ridingLock.isHeld) ridingLock.release()
        runCatching { unregisterReceiver(batteryReceiver) }
        runCatching { unregisterReceiver(providersReceiver) }
        runCatching { unregisterReceiver(debugReceiver) }
        runCatching { (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(netCallback) }
        instance = null
        StatusHub.serviceRunning.value = false
        super.onDestroy()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        DebugLog.log("Android asked the service to stop (timeout, type $fgsType)")
        if (fgsType == ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE) stopSelf()
    }

    /**
     * Android crashes an app whose service was started with
     * startForegroundService but never calls startForeground. When tracking
     * can't run (no location permission), satisfy that with a short service
     * on Android 14+ (it needs no location permission), report the fault and
     * stop at once.
     */
    private fun exitBlocked(fault: TrackerFault) {
        runCatching {
            val type = when {
                Build.VERSION.SDK_INT >= 34 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE
                Build.VERSION.SDK_INT >= 29 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
                else -> 0
            }
            val (title, text) = faultText(fault)
            ServiceCompat.startForeground(this, Notifications.ID_TRACKING, Notifications.tracking(this, title, text), type)
        }.onFailure { DebugLog.log("Could not satisfy the foreground start: ${it.javaClass.simpleName}") }
        DebugLog.log("Tracker can't run: ${fault.wire}")
        StatusHub.message.value = faultText(fault).second
        FaultReporter.report(this, fault)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        StatusHub.serviceRunning.value = false
        stopSelf()
    }

    private fun goForeground(): Boolean = try {
        val (title, text) = notificationText()
        ServiceCompat.startForeground(
            this,
            Notifications.ID_TRACKING,
            Notifications.tracking(this, title, text),
            if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0,
        )
        StatusHub.serviceRunning.value = true
        true
    } catch (e: Exception) {
        DebugLog.log("Could not go foreground: ${e.javaClass.simpleName} ${e.message}")
        false
    }

    /** The wake-up alarm fired while the service is alive. */
    fun tickNow() {
        if (!ready) return
        heartbeat(force = true)
        machine.tick()
    }

    private fun ensureMachine() {
        if (ready) return
        ready = true
        prefs.reportedFault = null
        machine.restore(prefs.config(), prefs.session(), prefs.sessionResort())
        afterActive()
        publish()
    }

    /** Things that run whenever a session is (still) active in this process. */
    private fun afterActive() {
        if (!machine.session.state.active) return
        refreshFault()
        WatchdogWorker.schedule(this)
        // Clear any batch an older version queued for wifi only: track now goes on any network.
        Uploads.kickPoints(this, replace = true)
        media.start(machine.session.startedAt)
        heartbeat(force = true)
    }

    private fun heartbeat(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (force || now - lastHeartbeat >= 30_000) {
            lastHeartbeat = now
            prefs.lastAliveAt = now
        }
    }

    private fun refreshFault() {
        if (!ready || !machine.session.state.active) return
        val f = PhoneChecks.runningFault(this)
        if (f != machine.session.fault) {
            machine.setFault(f)
            if (f != null) faultText(f).let { (t, x) -> Notifications.problem(this, t, x) } else Notifications.clearProblem(this)
        }
    }

    // ------------------------------------------------------------------ START / STOP

    private fun handleStart() {
        ensureMachine()
        if (machine.session.state.active || starting) return
        starting = true
        main.removeCallbacks(ticker)
        main.post(ticker)
        StatusHub.starting.value = true
        StatusHub.message.value = null
        refreshNotification()
        io.launch {
            val fresh = fetchConfig(timeoutMs = 6000)
            val cfg = fresh ?: prefs.config()
            main.post {
                val blocker = machine.startBlocker(cfg)
                if (blocker != null) {
                    refused(blocker)
                    return@post
                }
                if (!Health.locationOn(this@TrackerService)) {
                    refused("Location is turned off. Turn it on, then tap START.")
                    return@post
                }
                DebugLog.log("START: finding the phone's position")
                val budget = (cfg?.tunables?.startFixTimeoutS ?: 20) * 1000L
                locateAndStart(cfg, fresh = false, deadline = System.currentTimeMillis() + budget)
            }
        }
    }

    /**
     * A recent cached position makes START instant. If that one says
     * "outside", look again with a fresh fix before saying no: the rider may
     * have just arrived. Both looks together stay within start_fix_timeout_s.
     */
    private fun locateAndStart(cfg: TrackerConfig?, fresh: Boolean, deadline: Long) {
        val left = max(3000L, deadline - System.currentTimeMillis())
        location.current(left, if (fresh) 0 else 20_000) { loc ->
            main.post {
                val fix = loc?.let(::toFix)
                if (fix != null) DebugLog.log("START ${if (fresh) "fresh" else "recent"} fix: acc ${fix.acc?.toInt()} m")
                val outside = fix != null && cfg != null && machine.pickResort(cfg, fix) == null
                if (!fresh && outside && deadline - System.currentTimeMillis() > 3000) {
                    locateAndStart(cfg, fresh = true, deadline = deadline)
                    return@post
                }
                when (val r = machine.start(cfg, fix)) {
                    is StartResult.Refused -> refused(r.why)
                    StartResult.Started -> {
                        starting = false
                        StatusHub.starting.value = false
                        Notifications.clearProblem(this@TrackerService)
                        NotificationManagerCompat.from(this@TrackerService).cancel(Notifications.ID_STOPPED)
                        afterActive()
                        publish()
                    }
                }
            }
        }
    }

    private fun refused(why: String) {
        starting = false
        StatusHub.starting.value = false
        StatusHub.message.value = why
        if (!machine.session.state.active) finishNow()
    }

    private fun finishNow() {
        // A START that arrived after the stop was queued wins.
        if (starting || (ready && machine.session.state.active)) return
        DebugLog.log("Service stopping")
        main.removeCallbacks(ticker)
        location.stop()
        motion.disarm()
        baro.stop()
        jumps.stop()
        media.stop()
        if (ridingLock.isHeld) ridingLock.release()
        Alarms.set(this, null)
        Uploads.kickPoints(this)
        Uploads.kickEvents(this)
        Uploads.kickMedia(this)
        // An app update that waited for the stop goes in after the last uploads.
        cc.aaro.corduroy.update.Updater.afterStop(this)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        StatusHub.serviceRunning.value = false
        stopSelf()
    }

    // ------------------------------------------------------------------ inputs

    private val ticker = object : Runnable {
        override fun run() {
            if (ready && machine.session.state.active) {
                machine.tick()
                watchGps()
                heartbeat()
                flushIfDue()
                val now = System.currentTimeMillis()
                if (now - lastFaultCheck >= 60_000) {
                    lastFaultCheck = now
                    refreshFault()
                }
            }
            main.postDelayed(this, 2000)
        }
    }

    private fun watchGps() {
        if (location.intervalMs == 0L || machine.session.state != TrackerState.RIDING) return
        val gap = System.currentTimeMillis() - lastFixAt
        if (lastFixAt > 0 && gap > 60_000 && !noFixLogged) {
            noFixLogged = true
            DebugLog.log("No GPS fix for ${gap / 1000} s")
        }
    }

    private var lastSpeed = 0.0
    private var lastSpeedAt = 0L

    private fun onLocation(loc: Location) {
        if (!ready) return
        lastFixAt = System.currentTimeMillis()
        if (loc.hasSpeed()) {
            lastSpeed = loc.speed.toDouble()
            lastSpeedAt = lastFixAt
        }
        if (noFixLogged) {
            noFixLogged = false
            DebugLog.log("GPS fixes back")
        }
        if (location.intervalMs in 1..5000) ridingLock.acquire(10 * 60 * 1000L)
        machine.onFix(toFix(loc))
    }

    private fun toFix(loc: Location) = Fix(
        t = loc.time,
        lat = loc.latitude,
        lon = loc.longitude,
        alt = if (loc.hasAltitude()) loc.altitude else null,
        spd = if (loc.hasSpeed()) loc.speed.toDouble() else null,
        acc = if (loc.hasAccuracy()) loc.accuracy.toDouble() else null,
        p = baro.reading(),
        spdAcc = if (Build.VERSION.SDK_INT >= 26 && loc.hasSpeedAccuracy()) loc.speedAccuracyMetersPerSecond.toDouble() else null,
    )

    private fun onJump(takeoff: Long, airtimeMs: Long) {
        if (!ready || machine.session.state != TrackerState.RIDING) return
        val tun = machine.config?.tunables ?: return
        // The detector applies jump_min/max_airtime_ms. Jumps count only while moving at
        // move_speed_mps or faster: a phone dropped in the lift line is not a jump.
        if (System.currentTimeMillis() - lastSpeedAt > 15_000 || lastSpeed < tun.moveSpeedMps) return
        DebugLog.log("Jump: ${airtimeMs} ms in the air")
        val id = UUID.randomUUID().toString()
        val json = org.json.JSONObject().put("id", id).put("t", takeoff).put("type", "jump").put("airtime_ms", airtimeMs)
        machine.session.resortId?.let { json.put("resort_id", it) }
        val dao = TrackDb.get(this).dao()
        io.launch {
            runCatching { dao.insertEvent(EventRow(id, takeoff, json.toString())) }
            Uploads.kickEvents(this@TrackerService)
        }
    }

    private val batteryReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            val b = readBattery(i) ?: return
            val changed = b != battery
            battery = b
            StatusHub.battery.value = b.percent
            if (changed && ready) machine.onBattery(b)
        }
    }

    private fun readBattery(i: Intent?): Battery? {
        i ?: return null
        val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
        if (level < 0 || scale <= 0) return null
        val plugged = i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0
        return Battery(level * 100 / scale, plugged)
    }

    /** The broadcast's reading; before the first one, ask BatteryManager directly. */
    override fun read(): Battery? = battery ?: PhoneChecks.batteryPercent(this)?.let { Battery(it, false) }

    private val providersReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            val on = Health.locationOn(c)
            if (on == locationWasOn) return // one change sends a broadcast per provider
            locationWasOn = on
            DebugLog.log("Location setting changed: ${if (on) "on" else "OFF"}")
            refreshFault()
        }
    }

    private val debugReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            DebugLog.log("Debug: pretend motion")
            if (ready) machine.onMotion()
        }
    }

    private val netCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            main.post {
                DebugLog.log("Network: online")
                if (System.currentTimeMillis() - prefs.configAt > 10 * 60 * 1000L) {
                    io.launch {
                        val cfg = fetchConfig(timeoutMs = 15_000) ?: return@launch
                        main.post { if (ready) machine.updateConfig(cfg) }
                    }
                }
            }
        }

        override fun onLost(network: Network) {
            DebugLog.log("Network: lost")
        }
    }

    private fun fetchConfig(timeoutMs: Int): TrackerConfig? {
        val token = prefs.token ?: return null
        return try {
            val r = Api(prefs.server, token).trackerConfig(timeoutMs)
            if (r.ok) {
                val cfg = Json.parseConfig(r.body)
                if (ConfigRules.mayPersist(prefs.session().state.active, cfg)) {
                    prefs.configJson = r.body
                } else {
                    DebugLog.log("New settings have no usable trip or area; keeping today's on disk too")
                }
                val skew = cfg.serverTime - System.currentTimeMillis()
                if (cfg.serverTime > 0 && kotlin.math.abs(skew) > 120_000) {
                    DebugLog.log("Phone clock is off by ${skew / 1000} s from the server")
                }
                DebugLog.log("Got settings from the server (${cfg.resorts.size} resort maps)")
                cfg
            } else {
                DebugLog.log("Settings fetch failed: HTTP ${r.code} ${r.errorCode() ?: ""}")
                if (r.code == 401) prefs.needsJoin = true
                null
            }
        } catch (e: Exception) {
            DebugLog.log("Settings fetch failed: ${Api.problem(e)}")
            null
        }
    }

    // ------------------------------------------------------------------ TrackerPorts

    @SuppressLint("MissingPermission")
    override fun gps(on: Boolean, intervalMs: Long) {
        if (!on) {
            location.stop()
            baro.stop()
            jumps.stop()
            if (ridingLock.isHeld) ridingLock.release()
            return
        }
        try {
            location.start(intervalMs)
            baro.start()
            lastFixAt = System.currentTimeMillis()
            // At full rate the CPU is busy anyway; hold it awake so timers and pings run.
            // In battery saver mode let it sleep between fixes.
            if (intervalMs <= 5000) ridingLock.acquire(10 * 60 * 1000L) else if (ridingLock.isHeld) ridingLock.release()
            if (machine.session.state == TrackerState.RIDING) jumps.start() else jumps.stop()
        } catch (e: SecurityException) {
            DebugLog.log("GPS refused: no permission")
            FaultReporter.report(this, PhoneChecks.runBlocker(this) ?: TrackerFault.NO_PERMISSION)
        }
    }

    override fun motion(armed: Boolean) {
        if (armed) motion.arm() else motion.disarm()
    }

    override fun record(fix: Fix) {
        val dao = TrackDb.get(this).dao()
        io.launch { runCatching { dao.insertPoint(PointRow.of(fix)) }.onFailure { DebugLog.log("DB write failed: $it") } }
        recordedSinceKick++
        flushIfDue()
    }

    /** Track goes up as it is recorded: every batch_max_points or 5 minutes, whichever comes first. */
    private fun flushIfDue() {
        val now = System.currentTimeMillis()
        val max = machine.config?.tunables?.batchMaxPoints ?: 3600
        if (!UploadRules.flushDue(recordedSinceKick, now - lastFlushAt, max)) return
        recordedSinceKick = 0
        lastFlushAt = now
        Uploads.kickPoints(this)
    }

    override fun live(ping: LivePing) {
        val token = prefs.token ?: return
        val body = Json.live(ping)
        netLock.acquire(20_000)
        io.launch {
            try {
                val r = Api(prefs.server, token).live(body)
                if (r.ok) {
                    prefs.lastLiveOkAt = System.currentTimeMillis()
                    if (ping.state != TrackerState.RIDING || ping.fault != null) {
                        DebugLog.log("Live update sent (${ping.state.wire}${ping.fault?.let { ", ${it.wire}" } ?: ""})")
                    }
                } else {
                    DebugLog.log("Live update refused: HTTP ${r.code} ${r.errorCode() ?: ""}")
                    if (r.code == 401) prefs.needsJoin = true
                }
            } catch (e: Exception) {
                DebugLog.log("Live update failed: ${Api.problem(e)}")
            } finally {
                if (netLock.isHeld) runCatching { netLock.release() }
            }
        }
    }

    override fun event(e: StateEvent) {
        val dao = TrackDb.get(this).dao()
        val row = EventRow(e.id, e.t, Json.event(e).toString())
        io.launch {
            runCatching { dao.insertEvent(row) }.onFailure { DebugLog.log("DB event write failed: $it") }
            Uploads.kickEvents(this@TrackerService)
        }
    }

    override fun notifyStopped(reason: StopReason, title: String, text: String) {
        Notifications.stopped(this, title, text)
    }

    override fun save(s: Session) {
        prefs.saveSession(s)
        publish()
    }

    override fun saveResort(r: cc.aaro.corduroy.core.ResortInfo?) {
        prefs.sessionResortJson = r?.let { Json.resort(it) }
    }

    override fun wakeAt(t: Long?) = Alarms.set(this, t)

    override fun finished() {
        main.post { finishNow() }
    }

    override fun log(msg: String) = DebugLog.log(msg)

    override fun newId(): String = UUID.randomUUID().toString()

    // ------------------------------------------------------------------ status

    private fun publish() {
        StatusHub.session.value = machine.session
        refreshNotification()
    }

    private fun notificationText(): Pair<String, String> {
        if (starting) return "Starting" to "Finding where you are..."
        if (!ready) return "Corduroy" to "Getting ready"
        val s = machine.session
        s.fault?.let { return faultText(it) }
        return when (s.state) {
            TrackerState.RIDING -> "Recording" to (if (s.lowPower) "Battery saver on. " else "") + s.reason
            TrackerState.PAUSED -> "Paused" to s.reason
            else -> "Corduroy" to s.reason
        }
    }

    private fun refreshNotification() {
        val (title, text) = notificationText()
        if (title == shownTitle && text == shownText) return
        shownTitle = title
        shownText = text
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        NotificationManagerCompat.from(this).notify(Notifications.ID_TRACKING, Notifications.tracking(this, title, text))
    }
}

/** Wakes the tracker at the machine's next deadline, even in Doze. */
object Alarms {
    private var lastAt: Long? = null

    private fun pi(context: Context) = PendingIntent.getBroadcast(
        context,
        7,
        Intent(context, AlarmReceiver::class.java),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun set(context: Context, at: Long?) {
        val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        if (at == null) {
            lastAt = null
            am.cancel(pi(context))
            return
        }
        // Never closer than 5 s. The machine already caps it at watchdog_s.
        val t = max(at, System.currentTimeMillis() + 5_000)
        if (t == lastAt) return // the 2 s tick asks for the same time again and again
        lastAt = t
        try {
            if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(context))
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(context))
            }
        } catch (e: SecurityException) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(context))
        }
    }
}

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val svc = TrackerService.instance
        if (svc != null) {
            svc.tickNow()
            return
        }
        DebugLog.init(context)
        if (Prefs(context).session().state.active) {
            DebugLog.log("Alarm found the tracker gone: restarting it")
            TrackerService.sendFromBackground(context, TrackerService.ACTION_TICK)
        }
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        DebugLog.init(context)
        val s = Prefs(context).session()
        DebugLog.log("Phone event: ${intent.action?.substringAfterLast('.')}; tracker was ${s.state}")
        if (!s.state.active) return
        TrackerService.sendFromBackground(context, TrackerService.ACTION_RESUME)
    }
}

/** Quick checks shared by the service and the screens. */
object Health {
    fun hasLocation(c: Context) =
        ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasCoarse(c: Context) =
        ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasBackground(c: Context) = Build.VERSION.SDK_INT < 29 ||
        ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasNotifications(c: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun batteryExempt(c: Context) =
        (c.getSystemService(Context.POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(c.packageName)

    fun locationOn(c: Context) = LocationManagerCompat.isLocationEnabled(c.getSystemService(Context.LOCATION_SERVICE) as LocationManager)
}
