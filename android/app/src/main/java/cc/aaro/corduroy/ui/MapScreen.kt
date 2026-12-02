package cc.aaro.corduroy.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import cc.aaro.corduroy.data.Prefs

/**
 * The server's web map, full screen. The page can read this rider's sign-in
 * through `window.CorduroyApp` (token(), riderId(), server()), so it can post
 * chat and show private media without asking again. The bridge only exists on
 * pages from the configured server; other links open in the browser.
 */
class CorduroyBridge(private val prefs: Prefs) {
    @JavascriptInterface fun token(): String = prefs.token ?: ""
    @JavascriptInterface fun riderId(): String = prefs.riderId ?: ""
    @JavascriptInterface fun server(): String = prefs.server
    @JavascriptInterface fun platform(): String = "android"
}

@SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
@Composable
fun MapScreen(onClose: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { Prefs(context) }
    val base = remember { prefs.server.trimEnd('/') }
    val host = remember { Uri.parse(base).host }
    var web by remember { mutableStateOf<WebView?>(null) }

    BackHandler {
        val w = web
        if (w != null && w.canGoBack()) w.goBack() else onClose()
    }

    Box(Modifier.fillMaxSize()) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    settings.mediaPlaybackRequiresUserGesture = false
                    settings.setGeolocationEnabled(false)
                    addJavascriptInterface(CorduroyBridge(prefs), "CorduroyApp")
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            val u = request.url
                            if (u.host == host) return false
                            runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, u).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                            return true
                        }

                        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                            // Tell the page it runs inside the app, as early as possible.
                            view.evaluateJavascript("window.CorduroyAppReady = true;", null)
                        }
                    }
                    loadUrl("$base/")
                    web = this
                }
            },
        )
        SmallFloatingActionButton(
            onClick = onClose,
            modifier = Modifier.align(Alignment.TopStart).safeDrawingPadding().padding(8.dp),
            containerColor = MaterialTheme.colorScheme.surfaceVariant,
        ) { Text("✕") }
    }

    DisposableEffect(Unit) {
        onDispose { web?.destroy() }
    }
}
