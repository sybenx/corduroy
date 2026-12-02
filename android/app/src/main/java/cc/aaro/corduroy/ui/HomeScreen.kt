package cc.aaro.corduroy.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import androidx.lifecycle.compose.LifecycleResumeEffect
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.core.DayRules
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.media.MediaWatcher
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.StatusHub
import cc.aaro.corduroy.tracker.TrackerService
import cc.aaro.corduroy.upload.Uploads
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private data class Checks(
    val location: Boolean,
    val always: Boolean,
    val notify: Boolean,
    val battery: Boolean,
    val locationOn: Boolean,
    val photos: Boolean,
) {
    val ready get() = location && always && notify && battery
    val missing get() = listOf(!location, !always, !notify, !battery, !photos).count { it }
}

private fun checks(c: Context) = Checks(
    Health.hasLocation(c), Health.hasBackground(c), Health.hasNotifications(c), Health.batteryExempt(c), Health.locationOn(c),
    MediaWatcher.canRead(c),
)



private fun timeText(t: Long): String = if (t <= 0) "Not yet" else SimpleDateFormat("h:mm a", Locale.US).format(Date(t)).lowercase(Locale.US)

@SuppressLint("BatteryLife")
@Composable
fun HomeScreen(onMaps: () -> Unit, onLeave: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { Prefs(context) }
    val session by StatusHub.session.collectAsState()
    val starting by StatusHub.starting.collectAsState()
    val message by StatusHub.message.collectAsState()
    val running by StatusHub.serviceRunning.collectAsState()
    val configVersion by ConfigHub.version.collectAsState()
    var check by remember { mutableStateOf(checks(context)) }
    var pending by remember { mutableIntStateOf(0) }
    var pendingPhotos by remember { mutableIntStateOf(0) }
    var setAside by remember { mutableIntStateOf(0) }
    var confirmLeave by remember { mutableStateOf<String?>(null) }
    var lastUpload by remember { mutableLongStateOf(prefs.lastUploadAt) }
    var lastLive by remember { mutableLongStateOf(prefs.lastLiveOkAt) }
    var battery by remember { mutableStateOf<Int?>(null) }
    var cell by remember { mutableStateOf(prefs.cellUpload) }
    var confirmStop by remember { mutableStateOf(false) }
    var startAfterSetup by remember { mutableStateOf(false) }
    var showMore by remember { mutableStateOf(false) }
    var needsJoin by remember { mutableStateOf(prefs.needsJoin) }
    val s = session ?: prefs.session()
    val config = remember(configVersion, s) { prefs.config() }

    LifecycleResumeEffect(Unit) {
        check = checks(context)
        onPauseOrDispose { }
    }
    LaunchedEffect(Unit) {
        while (true) {
            pending = withContext(Dispatchers.IO) { runCatching { TrackDb.get(context).dao().pendingPointCount() }.getOrDefault(0) }
            pendingPhotos = withContext(Dispatchers.IO) { runCatching { TrackDb.get(context).dao().mediaPending() }.getOrDefault(0) }
            setAside = withContext(Dispatchers.IO) { runCatching { TrackDb.get(context).dao().quarantinedCount() }.getOrDefault(0) }
            lastUpload = prefs.lastUploadAt
            lastLive = prefs.lastLiveOkAt
            battery = StatusHub.battery.value ?: batteryPercent(context)
            check = checks(context)
            needsJoin = prefs.needsJoin
            delay(3000)
        }
    }

    fun start() {
        StatusHub.message.value = null
        TrackerService.send(context, TrackerService.ACTION_START)
    }

    // ---------------------------------------------------------------- setup, one tap per step
    val step = remember { intArrayOf(0) }
    lateinit var next: () -> Unit
    val fine = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { next() }
    val background = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { next() }
    val notify = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { next() }
    val batteryLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { next() }
    val photosLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        next()
        if (MediaWatcher.canRead(context) && TrackerService.instance != null) TrackerService.send(context, TrackerService.ACTION_RESUME)
    }
    next = {
        check = checks(context)
        var launched = false
        while (!launched && step[0] < 5) {
            step[0]++
            when (step[0]) {
                1 -> if (!check.location) {
                    fine.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
                    launched = true
                }
                2 -> if (check.location && !check.always && Build.VERSION.SDK_INT >= 29) {
                    background.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                    launched = true
                }
                3 -> if (!check.notify && Build.VERSION.SDK_INT >= 33) {
                    notify.launch(Manifest.permission.POST_NOTIFICATIONS)
                    launched = true
                }
                4 -> if (!check.battery) {
                    launched = runCatching {
                        batteryLauncher.launch(
                            Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}")),
                        )
                    }.isSuccess
                }
                5 -> if (!check.photos) {
                    photosLauncher.launch(MediaWatcher.permissions())
                    launched = true
                }
            }
        }
        if (!launched) {
            DebugLog.log("Setup: location ${check.location}, all the time ${check.always}, notifications ${check.notify}, battery ${check.battery}")
            if (startAfterSetup && check.location) start()
            startAfterSetup = false
        }
    }
    fun runSetup(thenStart: Boolean) {
        startAfterSetup = thenStart
        step[0] = 0
        next()
    }

    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // Who and where
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(14.dp).background(parseColor(prefs.riderColor ?: "#888888"), CircleShape))
                Spacer(Modifier.size(10.dp))
                Text(prefs.riderName ?: "", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                Text(prefs.groupName ?: "", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 14.sp)
            }
            val trip = config?.trip
            Text(
                if (trip != null) {
                    val a = DayRules.parseDate(trip.startDate)
                    val b = DayRules.parseDate(trip.endDate)
                    "${trip.resortName}" + if (a != null && b != null) ", ${DayRules.dateText(a)} to ${DayRules.dateText(b)}" else ""
                } else if (config == null) "Connect once to get your trip" else "No trip planned right now",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            // State
            Surface(color = MaterialTheme.colorScheme.surfaceVariant, shape = RoundedCornerShape(16.dp)) {
                Column(Modifier.fillMaxWidth().padding(20.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    val interrupted = s.state.active && !running && !starting
                    val title = when {
                        starting -> "Starting"
                        interrupted -> "On hold"
                        s.state == TrackerState.RIDING -> "Recording"
                        s.state == TrackerState.PAUSED -> "Paused"
                        s.state == TrackerState.STOPPED -> "Stopped"
                        else -> "Ready"
                    }
                    Text(title, fontSize = 30.sp, fontWeight = FontWeight.Bold)
                    val reason = when {
                        starting -> "Finding where you are..."
                        interrupted && !check.location -> "Corduroy can't see your location. Tap Set up."
                        interrupted -> "Your phone paused Corduroy. It picks up again in a moment."
                        s.state == TrackerState.OFF -> "Tap START when you get to the mountain. It records all day on its own."
                        else -> s.reason
                    }
                    Text(reason, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (s.state != TrackerState.OFF && !starting) {
                        Text("Since ${timeText(s.since)}", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 13.sp)
                    }
                    if (s.state == TrackerState.RIDING && s.lowPower) {
                        Text("Battery saver on: records a bit less often so the phone lasts.", fontSize = 13.sp)
                    }
                }
            }

            if (needsJoin) {
                Surface(color = MaterialTheme.colorScheme.surfaceVariant, shape = RoundedCornerShape(12.dp)) {
                    Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Join again to keep sharing", fontWeight = FontWeight.SemiBold)
                        Text(
                            "The server doesn't recognize this phone anymore. Join again and tap your name. Everything recorded so far is kept.",
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Button(onClick = onLeave, modifier = Modifier.fillMaxWidth()) { Text("Join again") }
                    }
                }
            }
            message?.let {
                Surface(color = MaterialTheme.colorScheme.surfaceVariant, shape = RoundedCornerShape(12.dp)) {
                    Text(it, Modifier.fillMaxWidth().padding(14.dp), fontWeight = FontWeight.Medium)
                }
            }
            if (!check.locationOn) {
                Text("Location is off on this phone. Turn it on to record.", color = StopRed)
            }

            // START / STOP
            if (s.state.active || starting) {
                Button(
                    onClick = { confirmStop = true },
                    enabled = !starting,
                    colors = ButtonDefaults.buttonColors(containerColor = StopRed, contentColor = Color.White),
                    modifier = Modifier.fillMaxWidth().height(72.dp),
                    shape = RoundedCornerShape(16.dp),
                ) { Text("STOP", fontSize = 24.sp, fontWeight = FontWeight.Bold) }
            } else {
                Button(
                    onClick = { if (check.location && check.notify) start() else runSetup(thenStart = true) },
                    colors = ButtonDefaults.buttonColors(containerColor = GoGreen, contentColor = Color.White),
                    modifier = Modifier.fillMaxWidth().height(72.dp),
                    shape = RoundedCornerShape(16.dp),
                ) { Text("START", fontSize = 24.sp, fontWeight = FontWeight.Bold) }
            }

            OutlinedButton(onClick = onMaps, modifier = Modifier.fillMaxWidth().height(56.dp), shape = RoundedCornerShape(16.dp)) {
                Text("MAPS", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            }

            // Setup card
            if (!check.ready) {
                Surface(color = MaterialTheme.colorScheme.surfaceVariant, shape = RoundedCornerShape(16.dp)) {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("So it records all day on its own", fontWeight = FontWeight.SemiBold)
                        SetupLine("Location", check.location)
                        if (Build.VERSION.SDK_INT >= 29) SetupLine("Location all the time", check.always)
                        if (Build.VERSION.SDK_INT >= 33) SetupLine("Notifications", check.notify)
                        SetupLine("Keep running in the background", check.battery)
                        SetupLine("Share photos you take while skiing", check.photos)
                        Button(onClick = { runSetup(thenStart = false) }, modifier = Modifier.fillMaxWidth()) {
                            Text("Set up (${check.missing} ${if (check.missing == 1) "tap" else "taps"})")
                        }
                    }
                }
            }

            // Numbers
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                InfoRow("Battery", battery?.let { "$it%" } ?: "-")
                InfoRow("Map updated", timeText(lastLive))
                InfoRow(
                    "Track uploaded",
                    timeText(lastUpload) + if (pending > 0) ", more on the way" else "",
                )
                if (pendingPhotos > 0) InfoRow("Photos to share", "$pendingPhotos")
                if (setAside > 0) {
                    Text(
                        "$setAside points couldn't upload. Corduroy keeps them and tries again tomorrow.",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        fontSize = 13.sp,
                    )
                }
                if (check.ready && !check.photos) {
                    TextButton(onClick = { step[0] = 4; next() }) { Text("Share photos you take while skiing", fontSize = 14.sp) }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Upload over cell data")
                        Text(
                            if (cell) "Track uploads as you go" else "Track waits for wifi. The map still updates live.",
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            fontSize = 13.sp,
                        )
                    }
                    Switch(checked = cell, onCheckedChange = {
                        cell = it
                        prefs.cellUpload = it
                        DebugLog.log("Cell upload ${if (it) "on" else "off"}")
                        Uploads.kickPoints(context, replace = true)
                        Uploads.kickMediaOriginals(context, replace = true)
                        Uploads.schedulePeriodic(context, update = true)
                    })
                }
            }

            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = { shareLog(context, prefs) }) { Text("Share log", fontSize = 13.sp) }
                TextButton(onClick = { showMore = !showMore }) { Text("More", fontSize = 13.sp) }
            }
            if (showMore) {
                Text("Server: ${prefs.server}", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text("Version ${BuildConfig.VERSION_NAME}${if (BuildConfig.DEBUG) " (test build)" else ""}", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (!s.state.active) {
                    TextButton(onClick = {
                        val warn = cc.aaro.corduroy.core.LeaveRules.unsentWarning(pending, pendingPhotos, setAside)
                        if (warn != null) {
                            confirmLeave = warn
                        } else {
                            leaveGroup(context, prefs)
                            onLeave()
                        }
                    }) { Text("Join as someone else", fontSize = 13.sp) }
                }
            }
        }
    }

    confirmLeave?.let { warn ->
        AlertDialog(
            onDismissRequest = { confirmLeave = null },
            title = { Text("Join as someone else?") },
            text = { Text("$warn Connect to wifi first to keep it.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmLeave = null
                    leaveGroup(context, prefs)
                    onLeave()
                }) { Text("Delete and continue") }
            },
            dismissButton = { TextButton(onClick = { confirmLeave = null }) { Text("Keep it") } },
        )
    }

    if (confirmStop) {
        AlertDialog(
            onDismissRequest = { confirmStop = false },
            title = { Text("Stop recording?") },
            text = { Text("Corduroy stops on its own when you leave or when the lifts close. Only stop if you're done for the day.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmStop = false
                    TrackerService.send(context, TrackerService.ACTION_STOP)
                }) { Text("Stop") }
            },
            dismissButton = { TextButton(onClick = { confirmStop = false }) { Text("Keep recording") } },
        )
    }
}

private fun leaveGroup(context: Context, prefs: Prefs) {
    DebugLog.log("Leaving the group on this phone")
    Thread { runCatching { TrackDb.get(context).clearAllTables() } }.start()
    prefs.forget()
    StatusHub.session.value = null
}

@Composable
private fun SetupLine(label: String, ok: Boolean) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(if (ok) "✓" else "•", fontWeight = FontWeight.Bold, color = if (ok) GoGreen else MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.size(10.dp))
        Text(label, color = if (ok) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface)
    }
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth()) {
        Text(label, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.weight(1f))
        Text(value)
    }
}

private fun batteryPercent(context: Context): Int? {
    val bm = context.getSystemService(Context.BATTERY_SERVICE) as android.os.BatteryManager
    return bm.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY).takeIf { it in 0..100 }
}

/** Shares the rolling log plus a short summary of the phone and settings. */
private fun shareLog(context: Context, prefs: Prefs) {
    val s = prefs.session()
    val header = buildString {
        appendLine("Corduroy ${BuildConfig.VERSION_NAME} (${if (BuildConfig.DEBUG) "debug" else "release"})")
        appendLine("Phone: ${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        appendLine("Server: ${prefs.server}")
        appendLine("State: ${s.state} since ${Date(s.since)}; reason: ${s.reason}; low power ${s.lowPower}")
        appendLine(
            "Location ${Health.hasLocation(context)}, all the time ${Health.hasBackground(context)}, " +
                "notifications ${Health.hasNotifications(context)}, battery exempt ${Health.batteryExempt(context)}, " +
                "location on ${Health.locationOn(context)}",
        )
        appendLine("Cell upload ${prefs.cellUpload}; last upload ${Date(prefs.lastUploadAt)}; last live ${Date(prefs.lastLiveOkAt)}")
        appendLine("Config: ${prefs.configJson?.take(600)}")
        appendLine("----")
    }
    val dir = File(context.cacheDir, "share").apply { mkdirs() }
    val f = File(dir, "corduroy-log.txt")
    f.writeText(header + DebugLog.text())
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", f)
    val send = Intent(Intent.ACTION_SEND)
        .setType("text/plain")
        .putExtra(Intent.EXTRA_STREAM, uri)
        .putExtra(Intent.EXTRA_SUBJECT, "Corduroy log")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    context.startActivity(Intent.createChooser(send, "Share log").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}
