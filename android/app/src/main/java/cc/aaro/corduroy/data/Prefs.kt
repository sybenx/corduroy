package cc.aaro.corduroy.data

import android.content.Context
import android.content.SharedPreferences
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.Session
import cc.aaro.corduroy.core.TrackerConfig
import java.util.UUID

/**
 * Small settings and the tracker's saved session. SharedPreferences with
 * commit() for the session, so a crash right after a transition keeps it.
 */
class Prefs(context: Context) {
    private val p: SharedPreferences = context.getSharedPreferences("corduroy", Context.MODE_PRIVATE)

    var server: String
        get() = p.getString("server", null)?.takeIf { it.isNotBlank() } ?: BuildConfig.DEFAULT_SERVER
        set(v) = p.edit().putString("server", v.trim().trimEnd('/')).apply()

    var token: String?
        get() = p.getString("token", null)
        set(v) = p.edit().putString("token", v).apply()

    var riderId: String?
        get() = p.getString("riderId", null)
        set(v) = p.edit().putString("riderId", v).apply()

    var riderName: String?
        get() = p.getString("riderName", null)
        set(v) = p.edit().putString("riderName", v).apply()

    var riderColor: String?
        get() = p.getString("riderColor", null)
        set(v) = p.edit().putString("riderColor", v).apply()

    var groupName: String?
        get() = p.getString("groupName", null)
        set(v) = p.edit().putString("groupName", v).apply()

    var groupId: String?
        get() = p.getString("groupId", null)
        set(v) = p.edit().putString("groupId", v).apply()

    var avatarUrl: String?
        get() = p.getString("avatarUrl", null)
        set(v) = p.edit().putString("avatarUrl", v).apply()

    /** The group's palette as the join screen showed it, comma separated; null on phones that joined before it was kept. */
    var palette: List<String>?
        get() = p.getString("palette", null)?.split(',')?.filter { it.isNotBlank() }
        set(v) = p.edit().putString("palette", v?.joinToString(",")).apply()

    /** Generated once and sent on every join attempt, so a retry never makes a second rider. */
    val deviceId: String
        get() = p.getString("deviceId", null) ?: UUID.randomUUID().toString().also {
            p.edit().putString("deviceId", it).commit()
        }

    var cellUpload: Boolean
        get() = p.getBoolean("cellUpload", false)
        set(v) = p.edit().putBoolean("cellUpload", v).apply()

    val joined: Boolean get() = token != null

    /** Last fault told to the map while the tracker could not run; cleared when it runs again. */
    var reportedFault: String?
        get() = p.getString("reportedFault", null)
        set(v) = p.edit().putString("reportedFault", v).apply()

    /** The FCM token the server already has. */
    var pushToken: String?
        get() = p.getString("pushToken", null)
        set(v) = p.edit().putString("pushToken", v).apply()

    /** Heartbeat of a running tracker, for the watchdog. */
    var lastAliveAt: Long
        get() = p.getLong("lastAliveAt", 0)
        set(v) = p.edit().putLong("lastAliveAt", v).apply()

    /** The server answered 401: this phone has to join again (its unsent track is kept). */
    var needsJoin: Boolean
        get() = p.getBoolean("needsJoin", false)
        set(v) = p.edit().putBoolean("needsJoin", v).apply()

    // ---------------------------------------------------------------- config cache

    var configJson: String?
        get() = p.getString("configJson", null)
        set(v) = p.edit().putString("configJson", v).putLong("configAt", System.currentTimeMillis()).apply()

    val configAt: Long get() = p.getLong("configAt", 0)

    fun config(): TrackerConfig? = configJson?.let { runCatching { Json.parseConfig(it) }.getOrNull() }

    // ---------------------------------------------------------------- session

    /** The session resort, boundary included: saved once at START (and when its map is updated). */
    var sessionResortJson: String?
        get() = p.getString("sessionResort", null)
        set(v) = p.edit().putString("sessionResort", v).commit().let { }

    fun sessionResort(): cc.aaro.corduroy.core.ResortInfo? = sessionResortJson?.let { Json.parseResort(it) }

    fun saveSession(s: Session) {
        p.edit().putString("session", Json.session(s)).commit()
    }

    fun session(): Session = p.getString("session", null)?.let { runCatching { Json.parseSession(it) }.getOrNull() } ?: Session()

    // ---------------------------------------------------------------- status

    var lastUploadAt: Long
        get() = p.getLong("lastUploadAt", 0)
        set(v) = p.edit().putLong("lastUploadAt", v).apply()

    var lastLiveOkAt: Long
        get() = p.getLong("lastLiveOkAt", 0)
        set(v) = p.edit().putLong("lastLiveOkAt", v).apply()

    var lastUploadProblem: String?
        get() = p.getString("lastUploadProblem", null)
        set(v) = p.edit().putString("lastUploadProblem", v).apply()

    fun forget() {
        val keepServer = p.getString("server", null)
        val keepDevice = deviceId
        p.edit().clear().putString("deviceId", keepDevice).apply {
            if (keepServer != null) putString("server", keepServer)
        }.commit()
    }
}
