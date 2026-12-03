package cc.aaro.corduroy.ui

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
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.JoinScreen as JoinData
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.Rider
import cc.aaro.corduroy.log.DebugLog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

fun parseColor(hex: String): Color = runCatching { Color(android.graphics.Color.parseColor(hex)) }.getOrDefault(Color.Gray)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun JoinScreen(onJoined: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { Prefs(context) }
    val scope = rememberCoroutineScope()
    var code by remember { mutableStateOf("") }
    var data by remember { mutableStateOf<JoinData?>(null) }
    var name by remember { mutableStateOf("") }
    var color by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var showServer by remember { mutableStateOf(false) }
    var server by remember { mutableStateOf(prefs.server) }

    fun lookUp() {
        if (code.isBlank() || busy) return
        busy = true
        error = null
        prefs.server = server
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    val api = Api(prefs.server)
                    val r = api.joinScreen(code)
                    when {
                        r.ok -> api.parseJoinScreen(r)
                        r.code == 403 -> "That code didn't work. Check it and try again."
                        r.code == 429 -> "Too many tries. Wait a minute, then try again."
                        else -> "The server answered ${r.code}. Try again in a moment."
                    }
                }.getOrElse { "Can't reach the server. Check the address under Server." }
            }
            busy = false
            when (result) {
                is JoinData -> data = result
                is String -> error = result
            }
        }
    }

    fun join(existing: Rider?) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            val result: Any = withContext(Dispatchers.IO) {
                runCatching {
                    val api = Api(prefs.server)
                    val r = api.join(code, prefs.deviceId, name.trim(), color, existing?.id)
                    when {
                        r.ok -> api.parseJoined(r)
                        r.code == 409 && r.errorCode() == "name_taken" -> "Someone already has that name. Try another, or pick it from the list if it's you."
                        r.code == 409 && r.errorCode() == "color_taken" -> "That color was just taken. Pick another."
                        r.code == 403 -> "That code didn't work anymore. Go back and type it again."
                        r.code == 422 -> "Check your name and color, then try again."
                        else -> "The server answered ${r.code}. Try again in a moment."
                    }
                }.getOrElse { "Can't reach the server. Try again." }
            }
            busy = false
            if (result is cc.aaro.corduroy.data.Joined) {
                prefs.token = result.token
                prefs.needsJoin = false
                prefs.riderId = result.rider.id
                prefs.riderName = result.rider.name
                prefs.riderColor = result.rider.color
                prefs.groupName = result.groupName
                prefs.groupId = result.groupId
                cc.aaro.corduroy.update.Updater.start(context, again = true)
                prefs.avatarUrl = result.rider.avatarUrl
                data?.let { d -> prefs.palette = d.palette.map { it.color } }
                DebugLog.log("Joined as ${result.rider.id.take(8)} on ${prefs.server}")
                onJoined()
            } else {
                error = result as String
                // Refresh taken colors and names, keeping the message.
                val fresh = withContext(Dispatchers.IO) {
                    runCatching { Api(prefs.server).let { a -> a.joinScreen(code).takeIf { it.ok }?.let(a::parseJoinScreen) } }.getOrNull()
                }
                if (fresh != null) {
                    data = fresh
                    if (fresh.palette.any { it.color == color && it.takenBy != null }) color = null
                }
            }
        }
    }

    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Spacer(Modifier.height(24.dp))
            Text("Hesh", fontSize = 34.sp, fontWeight = FontWeight.Bold)
            Text("Ski Tracker", fontSize = 16.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            val d = data
            if (d == null) {
                Text(
                    "Type your group's code once. After that, START is all you tap.",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedTextField(
                    value = code,
                    onValueChange = { code = it },
                    label = { Text("Group code") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        keyboardType = KeyboardType.Ascii,
                        imeAction = ImeAction.Go,
                    ),
                    keyboardActions = KeyboardActions(onGo = { lookUp() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(onClick = { lookUp() }, enabled = code.isNotBlank() && !busy, modifier = Modifier.fillMaxWidth().height(52.dp)) {
                    Text(if (busy) "Checking..." else "Continue")
                }
            } else {
                Text("Welcome to ${d.groupName.ifBlank { "the group" }}", fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                if (d.riders.isNotEmpty()) {
                    Text("Already joined on another phone? Tap your name.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        d.riders.forEach { r ->
                            OutlinedButton(onClick = { join(r) }, enabled = !busy) {
                                Box(Modifier.size(12.dp).background(parseColor(r.color), CircleShape))
                                Spacer(Modifier.size(8.dp))
                                Text(r.name)
                            }
                        }
                    }
                    Spacer(Modifier.height(4.dp))
                    Text("New here?", fontWeight = FontWeight.SemiBold)
                }
                OutlinedTextField(
                    value = name,
                    onValueChange = { if (it.length <= 32) name = it },
                    label = { Text("Your name") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Done),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text("Your color on the map", color = MaterialTheme.colorScheme.onSurfaceVariant)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    d.palette.forEach { p ->
                        val taken = p.takenBy != null
                        val picked = color == p.color
                        Box(
                            Modifier
                                .semantics { contentDescription = if (taken) "Color taken" else "Color ${p.color}" }
                                .size(44.dp)
                                .alpha(if (taken) 0.25f else 1f)
                                .border(if (picked) 3.dp else 0.dp, MaterialTheme.colorScheme.onSurface, CircleShape)
                                .padding(if (picked) 5.dp else 0.dp)
                                .background(parseColor(p.color), CircleShape)
                                .clickable(enabled = !taken) { color = p.color },
                        )
                    }
                }
                Button(
                    onClick = { join(null) },
                    enabled = name.isNotBlank() && color != null && !busy,
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                ) { Text(if (busy) "Joining..." else "Join") }
                TextButton(onClick = { data = null; error = null }) { Text("Use a different code") }
            }
            error?.let {
                Text(it, color = StopRed, modifier = Modifier.fillMaxWidth())
            }
            Spacer(Modifier.height(16.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = { showServer = !showServer }) {
                    Text("Server", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 13.sp)
                }
            }
            if (showServer) {
                OutlinedTextField(
                    value = server,
                    onValueChange = { server = it },
                    label = { Text("Server address") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                )
            }
        }
    }
}
