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
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.StatusHub
import cc.aaro.corduroy.tracker.TrackerService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import cc.aaro.corduroy.core.UpdateRules
import cc.aaro.corduroy.update.Updater
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** The near-black of the web map's Join button, and a light neutral, for the two big buttons. */
val Ink = Color(0xFF1B1F26)
val Mist = Color(0xFFECEEF1)
val LiveRed = Color(0xFFE5484D)

private data class Checks(val location: Boolean, val always: Boolean, val notify: Boolean, val battery: Boolean, val locationOn: Boolean) {
    val ready get() = location && always && notify && battery
    val missing get() = listOf(!location, !always, !notify, !battery).count { it }
}

private fun checks(c: Context) = Checks(
    Health.hasLocation(c), Health.hasBackground(c), Health.hasNotifications(c), Health.batteryExempt(c), Health.locationOn(c),
)

fun timeText(t: Long): String = if (t <= 0) "not yet" else SimpleDateFormat("h:mm a", Locale.US).format(Date(t)).lowercase(Locale.US)

/**
 * The main screen: a small status line, then two big buttons that fill the
 * phone: START (STOP while tracking, with a live dot and the resort) and
 * MAPS. Everything else lives behind your name (the You screen).
 */
@SuppressLint("BatteryLife")
@Composable
fun HomeScreen(onMaps: () -> Unit, onYou: () -> Unit, onJoinAgain: () -> Unit, onStatus: () -> Unit = {}) {
    val context = LocalContext.current
    val prefs = remember { Prefs(context) }
    val session by StatusHub.session.collectAsState()
    val starting by StatusHub.starting.collectAsState()
    val message by StatusHub.message.collectAsState()
    val update by Updater.view.collectAsState()
    val running by StatusHub.serviceRunning.collectAsState()
    var check by remember { mutableStateOf(checks(context)) }
    var pending by remember { mutableIntStateOf(0) }
    var setAside by remember { mutableIntStateOf(0) }
    var lastUpload by remember { mutableLongStateOf(prefs.lastUploadAt) }
    var battery by remember { mutableStateOf<Int?>(null) }
    var confirmStop by remember { mutableStateOf(false) }
    var startAfterSetup by remember { mutableStateOf(false) }
    var needsJoin by remember { mutableStateOf(prefs.needsJoin) }
    var name by remember { mutableStateOf(prefs.riderName ?: "") }
    var color by remember { mutableStateOf(prefs.riderColor ?: "#888888") }
    var avatar by remember { mutableStateOf(prefs.avatarUrl) }
    val s = session ?: prefs.session()
    val configVersion by ConfigHub.version.collectAsState()
    // "Runs and lifts" shows when a resort has its status page set.
    val hasStatusPage = remember(configVersion, s.state, s.resortId) { StatusPages.pick(prefs) != null }

    LifecycleResumeEffect(Unit) {
        check = checks(context)
        name = prefs.riderName ?: ""
        color = prefs.riderColor ?: "#888888"
        avatar = prefs.avatarUrl
        onPauseOrDispose { }
    }
    LaunchedEffect(Unit) {
        while (true) {
            val dao = TrackDb.get(context).dao()
            pending = withContext(Dispatchers.IO) { runCatching { dao.pendingPointCount() }.getOrDefault(0) }
            setAside = withContext(Dispatchers.IO) { runCatching { dao.quarantinedCount() }.getOrDefault(0) }
            lastUpload = prefs.lastUploadAt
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
    next = {
        check = checks(context)
        var launched = false
        while (!launched && step[0] < 4) {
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

    val tracking = s.state.active || starting
    val interrupted = s.state.active && !running && !starting
    val title = when {
        starting -> "Starting"
        interrupted -> "On hold"
        s.state == TrackerState.RIDING -> "Recording"
        s.state == TrackerState.PAUSED -> "Paused"
        s.state == TrackerState.STOPPED -> "Stopped"
        else -> "Ready"
    }
    val reason = when {
        starting -> "Finding where you are..."
        interrupted && !check.location -> "Corduroy can't see your location. Tap your name, then Set up."
        interrupted -> "Your phone paused Corduroy. It picks up again in a moment."
        s.state == TrackerState.OFF -> "Tap START at the mountain. It records all day on its own."
        else -> s.reason
    }

    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // You: picture and name (tap to edit), settings behind the gear.
            Row(verticalAlignment = Alignment.CenterVertically) {
                Row(
                    Modifier
                        .clip(RoundedCornerShape(24.dp))
                        .clickable(onClickLabel = "Edit your profile", role = Role.Button) { onYou() }
                        .padding(end = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RiderAvatar(name, color, avatar, 40.dp, prefs.server)
                    Spacer(Modifier.size(10.dp))
                    Text(name, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Spacer(Modifier.weight(1f))
                Box(
                    Modifier
                        .size(48.dp)
                        .clip(CircleShape)
                        .clickable(onClickLabel = "Settings", role = Role.Button) { onYou() }
                        .semantics { contentDescription = "Settings" },
                    contentAlignment = Alignment.Center,
                ) { Text("⚙", fontSize = 24.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            }

            // Status, small.
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(title, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.weight(1f))
                    battery?.let { Text("Battery $it%", fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                }
                Text(reason, fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val uploaded = "Track uploaded ${timeText(lastUpload)}" + if (pending > 0 && tracking) ", more on the way" else ""
                Text(uploaded, fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (setAside > 0) {
                    Text("$setAside points couldn't upload. Corduroy tries again tomorrow.", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }

            if (needsJoin) {
                Notice("This phone needs to join again. Your recorded track is kept.", "Join again", onJoinAgain)
            }
            message?.let { Notice(it, null, null) }
            if (update.status == UpdateRules.Status.NEEDS_TAP) {
                Notice("An update is ready. Tap to install.", "Install") { Updater.onTap(context) }
            }
            if (!check.locationOn) Notice("Location is off on this phone. Turn it on to record.", null, null)
            if (!check.ready) {
                Notice(
                    "One-time setup so it records all day on its own (${check.missing} ${if (check.missing == 1) "tap" else "taps"}).",
                    "Set up",
                ) { runSetup(thenStart = false) }
            }

            // The two big buttons.
            Column(Modifier.weight(1f).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                BigButton(
                    label = if (tracking) "STOP" else "START",
                    sub = when {
                        starting -> "Finding where you are"
                        tracking && s.resortName.isNotBlank() -> "${if (s.state == TrackerState.PAUSED) "Paused" else "Recording"} at ${s.resortName}"
                        tracking -> "Recording"
                        else -> ""
                    },
                    live = s.state == TrackerState.RIDING && !interrupted,
                    paused = s.state == TrackerState.PAUSED,
                    container = Ink,
                    content = Color.White,
                    enabled = !starting,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    a11y = if (tracking) "Stop recording" else "Start recording",
                ) {
                    if (tracking) confirmStop = true else if (check.location && check.notify) start() else runSetup(thenStart = true)
                }
                BigButton(
                    label = "MAPS",
                    sub = "",
                    live = false,
                    paused = false,
                    container = Mist,
                    content = Ink,
                    enabled = true,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    a11y = "Open the map",
                    onClick = onMaps,
                )
            }
            if (hasStatusPage) {
                OutlinedButton(
                    onClick = onStatus,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                ) { Text("Runs and lifts", fontSize = 16.sp, color = MaterialTheme.colorScheme.onSurface) }
            }
        }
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

/** A short line with an optional action, for the few things that need attention. */
@Composable
private fun Notice(text: String, action: String?, onAction: (() -> Unit)?) {
    Surface(color = MaterialTheme.colorScheme.surfaceVariant, shape = RoundedCornerShape(12.dp)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(text, Modifier.weight(1f), fontSize = 14.sp)
            if (action != null && onAction != null) {
                Spacer(Modifier.size(8.dp))
                Button(onClick = onAction, colors = ButtonDefaults.buttonColors(containerColor = Ink, contentColor = Color.White)) {
                    Text(action)
                }
            }
        }
    }
}

/** One of the two big buttons: a huge bold label, a small line under it, and a live dot when recording. */
@Composable
private fun BigButton(
    label: String,
    sub: String,
    live: Boolean,
    paused: Boolean,
    container: Color,
    content: Color,
    enabled: Boolean,
    modifier: Modifier,
    a11y: String,
    onClick: () -> Unit,
) {
    Surface(
        modifier = modifier
            .clip(RoundedCornerShape(28.dp))
            .clickable(enabled = enabled, onClickLabel = a11y, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = if (sub.isEmpty()) a11y else "$a11y. $sub" },
        color = container,
        contentColor = content,
        shape = RoundedCornerShape(28.dp),
    ) {
        Column(
            Modifier.fillMaxSize().padding(20.dp).alpha(if (enabled) 1f else 0.6f),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(label, fontSize = 64.sp, fontWeight = FontWeight.Black, letterSpacing = 2.sp)
            if (sub.isNotEmpty()) {
            Spacer(Modifier.height(8.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (live || paused) {
                    LiveDot(pulsing = live, color = if (live) LiveRed else Color(0xFFB0B7C3))
                    Spacer(Modifier.size(8.dp))
                }
                Text(sub, fontSize = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            }
        }
    }
}

@Composable
private fun LiveDot(pulsing: Boolean, color: Color) {
    val a = if (pulsing) {
        val t = rememberInfiniteTransition(label = "live")
        t.animateFloat(0.35f, 1f, infiniteRepeatable(tween(900), RepeatMode.Reverse), label = "live-alpha").value
    } else {
        1f
    }
    Box(Modifier.size(14.dp).alpha(a).background(color, CircleShape))
}

fun batteryPercent(context: Context): Int? {
    val bm = context.getSystemService(Context.BATTERY_SERVICE) as android.os.BatteryManager
    return bm.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY).takeIf { it in 0..100 }
}
