package cc.aaro.corduroy.ui

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.core.LeaveRules
import cc.aaro.corduroy.core.ProfileRules
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.Rider
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.media.MediaWatcher
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.StatusHub
import cc.aaro.corduroy.tracker.TrackerService
import cc.aaro.corduroy.upload.Uploads
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import cc.aaro.corduroy.core.UpdateRules
import cc.aaro.corduroy.update.Updater
import java.io.File
import java.util.Date
import kotlin.math.max

/**
 * You: picture, name, color and who sees your photos, plus the settings that
 * used to crowd the main screen (photos over cell, share log, server, join
 * as someone else).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun YouScreen(onBack: () -> Unit, onLeave: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { Prefs(context) }
    val scope = rememberCoroutineScope()
    var me by remember { mutableStateOf<Rider?>(null) }
    var others by remember { mutableStateOf<List<Rider>>(emptyList()) }
    var name by remember { mutableStateOf(prefs.riderName ?: "") }
    var color by remember { mutableStateOf(prefs.riderColor ?: "#888888") }
    var avatar by remember { mutableStateOf(prefs.avatarUrl) }
    var mediaPublic by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf<String?>(null) }
    var cell by remember { mutableStateOf(prefs.cellUpload) }
    var photos by remember { mutableStateOf(MediaWatcher.canRead(context)) }
    var confirmLeave by remember { mutableStateOf<String?>(null) }
    var pending by remember { mutableIntStateOf(0) }

    BackHandler(onBack = onBack)

    fun api() = Api(prefs.server, prefs.token)

    /** Keeps the main screen in step with what the server now says. */
    fun adopt(r: Rider) {
        me = r
        name = r.name
        color = r.color
        avatar = r.avatarUrl
        mediaPublic = r.mediaPublic
        prefs.riderName = r.name
        prefs.riderColor = r.color
        prefs.avatarUrl = r.avatarUrl
    }

    LaunchedEffect(Unit) {
        val result = withContext(Dispatchers.IO) {
            runCatching { api().me().let { r -> if (r.ok) api().parseMe(r) else null } }.getOrNull()
        }
        if (result != null) {
            adopt(result.rider)
            others = result.others
            prefs.groupId = result.groupId
        } else {
            note = "Can't reach the server right now. Changes need a connection."
        }
        pending = withContext(Dispatchers.IO) {
            runCatching { TrackDb.get(context).dao().let { it.pendingPointCount() + it.quarantinedCount() } }.getOrDefault(0)
        }
    }

    /** One profile change; [ok] runs with the updated rider. */
    fun save(changes: JSONObject, ok: (Rider) -> Unit = ::adopt) {
        busy = true
        note = null
        scope.launch {
            val outcome = withContext(Dispatchers.IO) {
                runCatching {
                    val r = api().updateMe(changes)
                    if (r.ok) api().rider(r.json()) else ProfileRules.errorText(r.errorCode(), r.code)
                }.getOrElse { "Can't reach the server. Try again." }
            }
            busy = false
            when (outcome) {
                is Rider -> {
                    ok(outcome)
                    DebugLog.log("Profile updated: ${changes.keys().asSequence().joinToString()}")
                }
                is String -> note = outcome
            }
        }
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        uri ?: return@rememberLauncherForActivityResult
        busy = true
        note = null
        scope.launch {
            val outcome = withContext(Dispatchers.IO) {
                runCatching {
                    val bytes = avatarJpeg(context, uri)
                    val r = api().putAvatar(bytes, "image/jpeg")
                    if (r.ok) api().rider(r.json()) else ProfileRules.errorText(r.errorCode(), r.code)
                }.getOrElse { "Couldn't use that picture. Try another one." }
            }
            busy = false
            when (outcome) {
                is Rider -> adopt(outcome)
                is String -> note = outcome
            }
        }
    }

    val photoAccess = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        photos = MediaWatcher.canRead(context)
        if (photos && TrackerService.instance != null) TrackerService.send(context, TrackerService.ACTION_RESUME)
    }

    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier.size(48.dp).clip(CircleShape).clickable(onClickLabel = "Back", role = Role.Button, onClick = onBack)
                        .semantics { contentDescription = "Back" },
                    contentAlignment = Alignment.Center,
                ) { Text("←", fontSize = 24.sp) }
                Text("You", fontSize = 24.sp, fontWeight = FontWeight.Bold)
            }

            // Picture
            Row(verticalAlignment = Alignment.CenterVertically) {
                RiderAvatar(name, color, avatar, 96.dp, prefs.server)
                Spacer(Modifier.size(16.dp))
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Button(
                        onClick = { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                        enabled = !busy,
                        colors = ButtonDefaults.buttonColors(containerColor = Ink, contentColor = Color.White),
                    ) { Text(if (avatar == null) "Add a picture" else "Change picture") }
                    if (avatar != null) {
                        TextButton(onClick = {
                            busy = true
                            scope.launch {
                                val ok = withContext(Dispatchers.IO) { runCatching { api().deleteAvatar().ok }.getOrDefault(false) }
                                busy = false
                                if (ok) {
                                    avatar = null
                                    prefs.avatarUrl = null
                                    me = me?.copy(avatarUrl = null)
                                } else {
                                    note = "Couldn't remove it. Try again."
                                }
                            }
                        }, enabled = !busy) { Text("Remove picture") }
                    }
                }
            }

            // Name
            val nameProblem = ProfileRules.nameProblem(name)
            OutlinedTextField(
                value = name,
                onValueChange = { if (it.length <= 40) name = it },
                label = { Text("Your name") },
                singleLine = true,
                isError = nameProblem != null && name.isNotEmpty(),
                supportingText = { if (nameProblem != null && name.isNotEmpty()) Text(nameProblem) },
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Done),
                modifier = Modifier.fillMaxWidth(),
            )
            if (me != null && name.trim() != me?.name && nameProblem == null) {
                Button(
                    onClick = { save(JSONObject().put("name", name.trim())) },
                    enabled = !busy,
                    colors = ButtonDefaults.buttonColors(containerColor = Ink, contentColor = Color.White),
                ) { Text("Save name") }
            }

            // Color
            Text("Your color on the map", color = MaterialTheme.colorScheme.onSurfaceVariant)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                ProfileRules.swatches(prefs.palette, color, others.map { it.color }).forEach { sw ->
                    Box(
                        Modifier
                            .size(48.dp)
                            .alpha(if (sw.taken) 0.25f else 1f)
                            .border(if (sw.mine) 3.dp else 0.dp, MaterialTheme.colorScheme.onSurface, CircleShape)
                            .padding(if (sw.mine) 6.dp else 0.dp)
                            .background(parseColor(sw.color), CircleShape)
                            .clickable(enabled = !sw.taken && !sw.mine && !busy && me != null, role = Role.Button) {
                                save(JSONObject().put("color", sw.color))
                            }
                            .semantics { contentDescription = if (sw.taken) "Color taken" else if (sw.mine) "Your color" else "Color ${sw.color}" },
                    )
                }
            }

            // Who sees your photos
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Show my photos and videos to people without the code")
                    Text("Your group always sees them.", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Switch(checked = mediaPublic, enabled = me != null && !busy, onCheckedChange = { on ->
                    mediaPublic = on
                    save(JSONObject().put("media_public", on))
                })
            }

            note?.let { Text(it, color = StopRed) }

            HorizontalDivider()

            // Settings that used to be on the main screen.
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Upload photos and videos over cell")
                    Text(
                        "Your track always uploads as you go." + if (cell) "" else " Full-size photos and videos wait for wifi.",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        fontSize = 13.sp,
                    )
                }
                Switch(checked = cell, onCheckedChange = {
                    cell = it
                    prefs.cellUpload = it
                    DebugLog.log("Photos and videos over cell ${if (it) "on" else "off"}")
                    Uploads.kickMediaOriginals(context, replace = true)
                })
            }
            if (!photos) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Share photos you take while skiing", Modifier.weight(1f))
                    OutlinedButton(onClick = { photoAccess.launch(MediaWatcher.permissions()) }) { Text("Turn on") }
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { shareLog(context, prefs) }) { Text("Share log") }
            }
            Text("Server: ${prefs.server}", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            val update by Updater.view.collectAsState()
            val installed = BuildConfig.VERSION_NAME + if (BuildConfig.DEBUG) " (test build)" else ""
            val tappable = update.status == UpdateRules.Status.NEEDS_TAP
            Text(
                UpdateRules.statusLine(installed, update.status, update.newName),
                fontSize = 13.sp,
                color = if (tappable) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = if (tappable) {
                    Modifier.clickable(onClickLabel = "Install the update", role = Role.Button) { Updater.onTap(context) }
                        .padding(vertical = 12.dp)
                } else Modifier,
            )
            if (!(StatusHub.session.value ?: prefs.session()).state.active) {
                TextButton(onClick = {
                    val warn = LeaveRules.unsentWarning(pending, 0)
                    if (warn != null) confirmLeave = warn else {
                        leaveGroup(context, prefs)
                        onLeave()
                    }
                }) { Text("Join as someone else") }
            }
            Spacer(Modifier.height(24.dp))
        }
    }

    confirmLeave?.let { warn ->
        AlertDialog(
            onDismissRequest = { confirmLeave = null },
            title = { Text("Join as someone else?") },
            text = { Text("$warn Connect to the internet first to keep it.") },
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
}

/** A rider's picture, or their color with their initial when they have none. */
@Composable
fun RiderAvatar(name: String, color: String, avatarUrl: String?, size: Dp, server: String) {
    val bitmap by produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, avatarUrl, server) {
        value = avatarUrl?.let { url ->
            withContext(Dispatchers.IO) {
                Api(server).bytes(url)?.let { b -> BitmapFactory.decodeByteArray(b, 0, b.size)?.asImageBitmap() }
            }
        }
    }
    val img = bitmap
    if (img != null) {
        Image(img, contentDescription = "Your picture", modifier = Modifier.size(size).clip(CircleShape), contentScale = ContentScale.Crop)
    } else {
        Box(Modifier.size(size).background(parseColor(color), CircleShape), contentAlignment = Alignment.Center) {
            Text(
                name.trim().take(1).uppercase(),
                color = Color.White,
                fontSize = (size.value * 0.42f).sp,
                fontWeight = FontWeight.Bold,
            )
        }
    }
}

/** The picked picture as a JPEG of at most 1024 px on its long side, the right way up. */
fun avatarJpeg(context: Context, uri: Uri): ByteArray {
    val bmp: Bitmap = if (Build.VERSION.SDK_INT >= 28) {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(context.contentResolver, uri)) { decoder, info, _ ->
            val w = info.size.width
            val h = info.size.height
            val scale = minOf(1.0, 1024.0 / max(w, h))
            decoder.setTargetSize((w * scale).toInt().coerceAtLeast(1), (h * scale).toInt().coerceAtLeast(1))
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }
    } else {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        var sample = 1
        while (max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= 1024) sample *= 2
        context.contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample })
        } ?: error("cannot decode")
    }
    return ByteArrayOutputStream().also { bmp.compress(Bitmap.CompressFormat.JPEG, 88, it) }.toByteArray()
}

fun leaveGroup(context: Context, prefs: Prefs) {
    DebugLog.log("Leaving the group on this phone")
    Thread { runCatching { TrackDb.get(context).clearAllTables() } }.start()
    prefs.forget()
    StatusHub.session.value = null
}

/** Shares the rolling log plus a short summary of the phone and settings. */
fun shareLog(context: Context, prefs: Prefs) {
    val s = prefs.session()
    val header = buildString {
        appendLine("Corduroy ${BuildConfig.VERSION_NAME} (${if (BuildConfig.DEBUG) "debug" else "release"})")
        appendLine("Phone: ${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        appendLine("Server: ${prefs.server}")
        appendLine("State: ${s.state} since ${Date(s.since)}; resort: ${s.resortName}; reason: ${s.reason}; low power ${s.lowPower}")
        appendLine(
            "Location ${Health.hasLocation(context)}, all the time ${Health.hasBackground(context)}, " +
                "notifications ${Health.hasNotifications(context)}, battery exempt ${Health.batteryExempt(context)}, " +
                "location on ${Health.locationOn(context)}",
        )
        appendLine("Photos over cell ${prefs.cellUpload}; last upload ${Date(prefs.lastUploadAt)}; last live ${Date(prefs.lastLiveOkAt)}")
        appendLine("Config: ${prefs.configJson?.take(600)}")
        appendLine("----")
    }
    val dir = File(context.cacheDir, "share").apply { mkdirs() }
    val f = File(dir, "corduroy-log.txt")
    f.writeText(header + cc.aaro.corduroy.log.DebugLog.text())
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", f)
    val send = Intent(Intent.ACTION_SEND)
        .setType("text/plain")
        .putExtra(Intent.EXTRA_STREAM, uri)
        .putExtra(Intent.EXTRA_SUBJECT, "Corduroy log")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    context.startActivity(Intent.createChooser(send, "Share log").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}
