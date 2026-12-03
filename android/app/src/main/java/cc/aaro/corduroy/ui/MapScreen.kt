package cc.aaro.corduroy.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.provider.MediaStore
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import java.io.File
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
import androidx.compose.runtime.rememberUpdatedState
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
fun MapScreen(path: String = "/", onClose: () -> Unit, onOpenStatus: (String) -> Unit = {}) {
    val context = LocalContext.current
    val openStatus = rememberUpdatedState(onOpenStatus)
    val prefs = remember { Prefs(context) }
    val base = remember { prefs.server.trimEnd('/') }
    val host = remember { Uri.parse(base).host }
    val token = remember { prefs.token }
    var web by remember { mutableStateOf<WebView?>(null) }

    // The web map's file inputs (profile picture, "Add watch file") open Android's picker.
    val pendingFiles = remember { arrayOfNulls<ValueCallback<Array<Uri>>>(1) }
    val captured = remember { arrayOfNulls<Uri>(1) }
    val fileLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        val callback = pendingFiles[0] ?: return@rememberLauncherForActivityResult
        pendingFiles[0] = null
        var uris = WebChromeClient.FileChooserParams.parseResult(res.resultCode, res.data)
        if (uris == null && res.resultCode == Activity.RESULT_OK) uris = captured[0]?.let { arrayOf(it) }
        callback.onReceiveValue(uris)
    }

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
                    // The map's "Runs and lifts" opens the native page: window.CorduroyApp.openStatus(resortId).
                    addJavascriptInterface(AppBridge { id -> openStatus.value(id) }, "CorduroyApp")
                    webChromeClient = object : WebChromeClient() {
                        override fun onShowFileChooser(
                            view: WebView,
                            callback: ValueCallback<Array<Uri>>,
                            params: FileChooserParams,
                        ): Boolean {
                            pendingFiles[0]?.onReceiveValue(null)
                            pendingFiles[0] = callback
                            captured[0] = null
                            val intent = fileChooserIntent(ctx, params) { captured[0] = it }
                            return try {
                                fileLauncher.launch(intent)
                                true
                            } catch (e: Exception) {
                                pendingFiles[0] = null
                                callback.onReceiveValue(null)
                                false
                            }
                        }
                    }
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

/** What the web map can ask of the app. Only pages on the group's server stay in this view. */
class AppBridge(private val onOpenStatus: (String) -> Unit) {
    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    @android.webkit.JavascriptInterface
    fun openStatus(resortId: String?) {
        val id = resortId?.trim().orEmpty()
        if (id.isEmpty() || id.length > 64) return
        main.post { onOpenStatus(id) }
    }
}

/**
 * What a web file input opens: the system picker for its accept types, plus
 * the camera when it asks for a picture (the photo lands in [onCapture]'s URI).
 */
private fun fileChooserIntent(context: Context, params: WebChromeClient.FileChooserParams, onCapture: (Uri) -> Unit): Intent {
    val pick = params.createIntent().addCategory(Intent.CATEGORY_OPENABLE)
    if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
    val wantsPicture = params.acceptTypes.any { it.startsWith("image") }
    if (!wantsPicture) return pick
    val file = File(File(context.cacheDir, "share").apply { mkdirs() }, "picture-${System.currentTimeMillis()}.jpg")
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    onCapture(uri)
    val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
        .putExtra(MediaStore.EXTRA_OUTPUT, uri)
        .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    camera.clipData = ClipData.newRawUri("", uri)
    return Intent.createChooser(pick, "Choose a picture").putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera))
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
