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
import cc.aaro.corduroy.upload.Uploads
import kotlin.concurrent.thread

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContent { CorduroyTheme { App() } }
    }

    override fun onResume() {
        super.onResume()
        val prefs = Prefs(this)
        if (!prefs.joined) return
        Uploads.schedulePeriodic(this)
        // A day that was cut short by the phone (killed, rebooted, permission back)
        // picks up again the moment the app is opened.
        val s = prefs.session()
        if (s.state.active && TrackerService.instance == null && Health.hasLocation(this)) {
            DebugLog.log("App opened with tracking interrupted: resuming")
            TrackerService.send(this, TrackerService.ACTION_RESUME)
        }
        if (StatusHub.session.value == null) StatusHub.session.value = s
        refreshConfig(prefs)
    }

    private fun refreshConfig(prefs: Prefs) {
        val token = prefs.token ?: return
        if (System.currentTimeMillis() - prefs.configAt < 60_000) return
        thread(name = "config") {
            try {
                val r = Api(prefs.server, token).trackerConfig(10_000)
                if (r.ok) {
                    Json.parseConfig(r.body)
                    prefs.configJson = r.body
                    ConfigHub.version.value++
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

object ConfigHub {
    val version = kotlinx.coroutines.flow.MutableStateFlow(0)
}

@Composable
fun App() {
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember { Prefs(context) }
    var screen by remember { mutableStateOf(if (prefs.joined) "home" else "join") }
    when (screen) {
        "join" -> JoinScreen(onJoined = { screen = "home" })
        "map" -> {
            BackHandler { screen = "home" }
            MapScreen(onClose = { screen = "home" })
        }
        else -> HomeScreen(onMaps = { screen = "map" }, onLeave = { screen = "join" })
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
