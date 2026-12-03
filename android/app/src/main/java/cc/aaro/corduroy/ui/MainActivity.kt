package cc.aaro.corduroy.ui

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.key
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.StatusHub
import cc.aaro.corduroy.tracker.TrackerService
import cc.aaro.corduroy.update.Updater
import cc.aaro.corduroy.upload.Uploads
import kotlin.concurrent.thread

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        takeMapPath(intent)
        setContent { CorduroyTheme { App() } }
        Updater.start(this)
        takeInstall(intent)
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        takeMapPath(intent)
        takeInstall(intent)
    }

    /** "An update is ready. Tap to install." was tapped. */
    private fun takeInstall(i: android.content.Intent?) {
        if (i?.action != Updater.ACTION_INSTALL) return
        i.action = null
        Updater.onTap(this)
    }

    override fun onStop() {
        super.onStop()
        // The only screen is gone (not a rotation): a waiting update can go in now.
        if (!isChangingConfigurations) Updater.onLeftScreen(this)
    }

    /** Every screen this app opens (pickers, Settings, share, links) passes here. */
    @Suppress("OVERRIDE_DEPRECATION", "DEPRECATION")
    override fun startActivityForResult(intent: android.content.Intent, requestCode: Int, options: Bundle?) {
        Updater.ownLaunchAt = android.os.SystemClock.elapsedRealtime()
        super.startActivityForResult(intent, requestCode, options)
    }

    override fun onPause() {
        Updater.foreground = false
        super.onPause()
    }

    /** A chat alert was tapped: open the map where it points. */
    private fun takeMapPath(i: android.content.Intent?) {
        i?.getStringExtra(cc.aaro.corduroy.tracker.Notifications.EXTRA_MAP_PATH)?.let { ConfigHub.mapPath.value = it }
    }

    override fun onResume() {
        super.onResume()
        Updater.onResume(this)
        val prefs = Prefs(this)
        if (!prefs.joined) return
        Uploads.schedulePeriodic(this)
        Uploads.kickMedia(this)
        cc.aaro.corduroy.push.Push.register(this)
        cc.aaro.corduroy.tracker.WatchdogWorker.schedule(this)
        // A day that was cut short by the phone (killed, rebooted, permission back)
        // picks up again the moment the app is opened.
        val s = prefs.session()
        if (s.state.active && TrackerService.instance == null && Health.hasLocation(this)) {
            DebugLog.log("App opened with tracking interrupted: resuming")
            TrackerService.send(this, TrackerService.ACTION_RESUME)
        }
        if (StatusHub.session.value == null) StatusHub.session.value = s
        ConfigHub.refresh(prefs)
    }
}

object ConfigHub {
    val version = kotlinx.coroutines.flow.MutableStateFlow(0)

    /** Where a tapped chat alert wants the map to open. */
    val mapPath = kotlinx.coroutines.flow.MutableStateFlow<String?>(null)

    /** Fetch the tracker settings (resorts, their pages, tunables); at most once a minute unless [now]. */
    fun refresh(prefs: Prefs, now: Boolean = false) {
        val token = prefs.token ?: return
        if (!now && System.currentTimeMillis() - prefs.configAt < 60_000) return
        thread(name = "config") {
            try {
                val r = Api(prefs.server, token).trackerConfig(10_000)
                if (r.ok) {
                    val cfg = Json.parseConfig(r.body)
                    // While tracking, never let an unusable config replace the day's on disk.
                    if (cc.aaro.corduroy.core.ConfigRules.mayPersist(prefs.session().state.active, cfg)) {
                        prefs.configJson = r.body
                        ConfigHub.version.value++
                    } else {
                        DebugLog.log("New settings have no usable trip or area; keeping today's")
                    }
                } else if (r.code == 401) {
                    DebugLog.log("Server no longer knows this phone (401)")
                    prefs.needsJoin = true
                }
            } catch (e: Exception) {
                DebugLog.log("Config refresh failed: ${Api.problem(e)}")
            }
        }
    }
}

@Composable
fun App() {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember { Prefs(context) }
    var screen by remember { mutableStateOf(if (prefs.joined) "home" else "join") }
    val askedPath by ConfigHub.mapPath.collectAsState()
    var mapPath by remember { mutableStateOf("/") }
    // "Runs and lifts" over whatever is open: null = closed, "" = the home screen's pick, else a resort id.
    var statusFor by remember { mutableStateOf<String?>(null) }
    androidx.compose.runtime.LaunchedEffect(askedPath) {
        val p = askedPath ?: return@LaunchedEffect
        if (prefs.joined) {
            mapPath = p
            screen = "map"
        }
        ConfigHub.mapPath.value = null
    }
    androidx.compose.foundation.layout.Box(androidx.compose.ui.Modifier) {
        when (screen) {
            "join" -> JoinScreen(onJoined = {
                screen = "home"
                ConfigHub.refresh(prefs, now = true) // the resorts and their pages, right away
            })
            "map" -> {
                BackHandler { screen = "home" }
                key(mapPath) {
                    MapScreen(path = mapPath, onClose = { screen = "home" }, onOpenStatus = { id -> statusFor = id })
                }
            }
            "you" -> YouScreen(onBack = { screen = "home" }, onLeave = { screen = "join" })
            else -> HomeScreen(
                onMaps = { mapPath = "/"; screen = "map" },
                onYou = { screen = "you" },
                onJoinAgain = { screen = "join" },
                onStatus = { statusFor = "" },
            )
        }
        statusFor?.let { id ->
            key(id) { StatusScreen(resortId = id.ifEmpty { null }, onClose = { statusFor = null }) }
        }
    }
}

@Composable
fun CorduroyTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val scheme = if (dark) {
        darkColorScheme(
            primary = Color(0xFFE8EEF4),
            onPrimary = Color(0xFF10151B),
            background = Color(0xFF0E1116),
            surface = Color(0xFF0E1116),
            surfaceVariant = Color(0xFF1A1F26),
            onSurface = Color(0xFFE8EEF4),
            onSurfaceVariant = Color(0xFFAAB4BF),
            outline = Color(0xFF3A434E),
        )
    } else {
        lightColorScheme(
            primary = Color(0xFF1B2430),
            onPrimary = Color.White,
            background = Color(0xFFF7F8FA),
            surface = Color(0xFFF7F8FA),
            surfaceVariant = Color(0xFFECEFF3),
            onSurface = Color(0xFF10151B),
            onSurfaceVariant = Color(0xFF55606C),
            outline = Color(0xFFC5CCD4),
        )
    }
    MaterialTheme(colorScheme = scheme, content = content)
}

/** The colors riders pick are data; these are only for START and STOP. */
val GoGreen = Color(0xFF1F9D55)
val StopRed = Color(0xFFD64545)
