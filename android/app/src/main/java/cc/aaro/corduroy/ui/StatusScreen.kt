package cc.aaro.corduroy.ui

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.ResortInfo
import cc.aaro.corduroy.core.ResortStatusFeed
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONTokener
import java.time.ZoneId
import kotlin.concurrent.thread

/**
 * "Runs and lifts" (contract 0.7.0): the resort's own status page, in the
 * app, as a normal visit by the rider. Once it has loaded while they look
 * at it, the lists the page already carries are shared with the group, once
 * per visit and again on refresh. A page without them is just a page.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun StatusScreen(resortId: String?, onClose: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { Prefs(context) }
    var resort by remember(resortId) { mutableStateOf(StatusPages.resort(prefs, resortId)) }
    var looked by remember(resortId) { mutableStateOf(resort != null) }
    val visit = remember(resort?.id) { resort?.let { StatusVisit(context.applicationContext, prefs, it) } }
    var web by remember { mutableStateOf<WebView?>(null) }
    val lifecycleOwner = LocalLifecycleOwner.current

    // A resort the phone's settings don't list with a page yet: ask the server once.
    LaunchedEffect(resortId) {
        if (resort != null) return@LaunchedEffect
        resort = withContext(Dispatchers.IO) { StatusPages.fetch(prefs, resortId) }
        looked = true
    }

    BackHandler {
        val w = web
        if (w != null && w.canGoBack()) w.goBack() else onClose()
    }

    Column(Modifier.fillMaxSize().blockTouches().background(MaterialTheme.colorScheme.background).windowInsetsPadding(WindowInsets.systemBars)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            TopIcon("←", "Back", onClose)
            Column(Modifier.weight(1f).padding(horizontal = 4.dp)) {
                Text("Runs and lifts", fontSize = 18.sp, fontWeight = FontWeight.Bold)
                resort?.let {
                    Text(it.name, fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (visit != null) TopIcon("↻", "Refresh") { visit.refresh(web) }
        }
        val r = resort
        val url = r?.statusUrl
        if (r == null || !ResortStatusFeed.loadable(url, allowHttp = BuildConfig.DEBUG)) {
            if (looked) {
                Text(
                    "This resort's run and lift page isn't set up yet.",
                    Modifier.padding(24.dp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            return@Column
        }
        AndroidView(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            factory = { ctx ->
                WebView(ctx).apply {
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    settings.setGeolocationEnabled(false)
                    webViewClient = object : WebViewClient() {
                        override fun onPageFinished(view: WebView, url: String?) {
                            visit?.loaded(view, url)
                        }
                    }
                    loadUrl(url!!)
                    web = this
                }
            },
        )
    }

    // Looking at it means this screen is in front: the read waits while the app is in the background.
    DisposableEffect(lifecycleOwner, visit) {
        val observer = LifecycleEventObserver { _, e ->
            when (e) {
                Lifecycle.Event.ON_RESUME -> visit?.looking = true
                Lifecycle.Event.ON_PAUSE -> visit?.looking = false
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        visit?.looking = lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            visit?.close()
        }
    }
    DisposableEffect(Unit) {
        onDispose { web?.destroy() }
    }
}

@Composable
private fun TopIcon(glyph: String, label: String, onClick: () -> Unit) {
    Box(
        Modifier
            .size(48.dp)
            .clip(CircleShape)
            .clickable(onClickLabel = label, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) { Text(glyph, fontSize = 22.sp) }
}

/** Which resort's page to open. */
object StatusPages {
    /** For the home screen's button: the session resort while tracking, else the nearest, else the first. */
    fun pick(prefs: Prefs): ResortInfo? {
        val s = prefs.session()
        val fix = s.lastFix
        return ResortStatusFeed.pick(prefs.config()?.resorts.orEmpty(), s.resortId.takeIf { s.state.active }, fix?.lat, fix?.lon)
    }

    /** [id] from the map, or the home screen's pick when null. */
    fun resort(prefs: Prefs, id: String?): ResortInfo? =
        if (id.isNullOrBlank()) pick(prefs)
        else prefs.config()?.resorts?.firstOrNull { it.id == id && !it.statusUrl.isNullOrBlank() }

    /** GET /api/resorts, for a page set after the phone's settings were last fetched. */
    fun fetch(prefs: Prefs, id: String?): ResortInfo? {
        val r = runCatching { Api(prefs.server, prefs.token).resorts() }.getOrNull() ?: return null
        if (!r.ok) return null
        val list = runCatching { r.json().optJSONArray("resorts") }.getOrNull() ?: return null
        val all = (0 until list.length()).mapNotNull { i -> list.optJSONObject(i)?.let { Json.parseResort(it.toString()) } }
        return if (id.isNullOrBlank()) ResortStatusFeed.pick(all, null, null, null)
        else all.firstOrNull { it.id == id && !it.statusUrl.isNullOrBlank() }
    }
}

/**
 * One visit to a status page: once it has loaded and the rider has been
 * looking at it for a moment, read the page's lists and share them once.
 * Refresh reads and shares again.
 */
class StatusVisit(private val app: Context, private val prefs: Prefs, private val resort: ResortInfo) {
    private val main = Handler(Looper.getMainLooper())
    private val zone = runCatching { ZoneId.of(resort.timezone) }.getOrNull()
    private var shared = false
    private var closed = false
    private var tries = 0
    private var waiting: Runnable? = null

    /** True while the screen is in front. */
    var looking = false
        set(v) {
            field = v
            if (v) waiting?.let { main.post(it) }
        }

    fun loaded(view: WebView, url: String?) {
        if (shared || closed || !ResortStatusFeed.samePage(resort.statusUrl, url)) return
        tries = 0
        later(view, DWELL_MS)
    }

    private fun later(view: WebView, delayMs: Long) {
        waiting?.let { main.removeCallbacks(it) }
        waiting = null
        main.postDelayed({ read(view) }, delayMs)
    }

    private fun read(view: WebView) {
        if (shared || closed) return
        if (!looking) {
            waiting = Runnable { waiting = null; read(view) }
            return
        }
        if (!ResortStatusFeed.samePage(resort.statusUrl, view.url)) return
        view.evaluateJavascript(ResortStatusFeed.READ_JS) { result ->
            if (shared || closed) return@evaluateJavascript
            val text = runCatching { JSONTokener(result ?: "null").nextValue() as? String }.getOrNull()
            val status = text?.let {
                ResortStatusFeed.fromVailFeed(it, view.url ?: resort.statusUrl, System.currentTimeMillis(), zone)
            }
            if (status == null) {
                // No lists (yet): some pages fill in a moment later. Otherwise it is just a page.
                if (++tries < 3) later(view, RETRY_MS)
                return@evaluateJavascript
            }
            shared = true
            send(status)
        }
    }

    private fun send(status: ResortStatusFeed.Status) {
        val token = prefs.token ?: return
        val server = prefs.server
        thread(name = "status-share") {
            val ok = try {
                Api(server, token).shareResortStatus(resort.id, status.toJson()).ok
            } catch (e: Exception) {
                DebugLog.log("Run and lift status not shared: ${Api.problem(e)}")
                false
            }
            if (ok) DebugLog.log("Shared run and lift status for ${resort.name}: ${status.runs.size} runs, ${status.lifts.size} lifts")
            main.post {
                if (!ok) {
                    shared = false // Refresh tries again
                } else if (!closed) {
                    Toast.makeText(app, "Shared with the group", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    fun refresh(view: WebView?) {
        shared = false
        tries = 0
        view?.reload()
    }

    fun close() {
        closed = true
        waiting = null
        main.removeCallbacksAndMessages(null)
    }

    companion object {
        /** How long the page shows before its lists are read: a real look, not a flash. */
        const val DWELL_MS = 1_500L
        const val RETRY_MS = 2_000L
    }
}
