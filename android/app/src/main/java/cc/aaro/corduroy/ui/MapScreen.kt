package cc.aaro.corduroy.ui

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.webkit.URLUtil
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import org.json.JSONObject

/**
 * The server's web map, full screen. The rider's token goes to the page the
 * way web/README.md describes: in the URL fragment on first load (the page
 * keeps it in localStorage and clears the address bar), and again through
 * `window.Corduroy.setToken` once the page is up. Save buttons download
 * through the phone's Downloads. Links to other sites open in the browser.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun MapScreen(path: String = "/", onClose: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { Prefs(context) }
    val base = remember { prefs.server.trimEnd('/') }
    val host = remember { Uri.parse(base).host }
    val token = remember { prefs.token }
    var web by remember { mutableStateOf<WebView?>(null) }

    BackHandler {
        val w = web
        if (w != null && w.canGoBack()) w.goBack() else onClose()
    }

    // Full screen between the status bar and the navigation bar; Back closes it.
    Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).windowInsetsPadding(WindowInsets.systemBars)) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    settings.setGeolocationEnabled(false)
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            val u = request.url
                            if (u.host == host) return false
                            runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, u).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                            return true
                        }

                        override fun onPageFinished(view: WebView, url: String?) {
                            if (token == null || Uri.parse(url ?: "").host != host) return
                            val t = JSONObject.quote(token)
                            view.evaluateJavascript("window.Corduroy && window.Corduroy.setToken && window.Corduroy.setToken($t);", null)
                        }
                    }
                    setDownloadListener { url, _, disposition, mime, _ -> download(ctx, url, disposition, mime) }
                    val start = base + "/" + path.trimStart('/')
                    // The page's own fragment wins; setToken after load covers that case.
                    loadUrl(if (token != null && '#' !in start) "$start#token=${Uri.encode(token)}" else start)
                    web = this
                }
            },
        )
    }

    DisposableEffect(Unit) {
        onDispose { web?.destroy() }
    }
}

/** Photos, videos and whole-day zips from the map's Save buttons, URL as given. */
private fun download(context: Context, url: String, disposition: String?, mime: String?) {
    try {
        val name = URLUtil.guessFileName(url, disposition, mime)
        val req = DownloadManager.Request(Uri.parse(url))
            .setTitle(name)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        if (!mime.isNullOrBlank()) req.setMimeType(mime)
        if (Build.VERSION.SDK_INT >= 29) req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        (context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(req)
        Toast.makeText(context, "Saving to Downloads", Toast.LENGTH_SHORT).show()
    } catch (e: Exception) {
        DebugLog.log("Download failed: ${e.javaClass.simpleName} ${e.message}")
        Toast.makeText(context, "Couldn't save that one", Toast.LENGTH_SHORT).show()
    }
}
