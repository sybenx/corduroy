package cc.aaro.corduroy.push

import android.content.Context
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.tracker.Notifications
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlin.concurrent.thread

/**
 * Chat alerts through Firebase Cloud Messaging. Active only in builds made
 * with a google-services.json; otherwise every call here does nothing.
 * The server holds alerts while the rider is Riding and sends them on a pause.
 */
object Push {
    fun available(c: Context): Boolean = BuildConfig.HAS_FCM && FirebaseApp.getApps(c).isNotEmpty()

    /** Ask Firebase for this phone's token and give it to the server. */
    fun register(c: Context) {
        if (!available(c) || Prefs(c).token == null) return
        runCatching {
            FirebaseMessaging.getInstance().token.addOnSuccessListener { send(c, it) }
        }.onFailure { DebugLog.log("Push: no token (${it.javaClass.simpleName})") }
    }

    fun send(c: Context, fcmToken: String) {
        val prefs = Prefs(c)
        val token = prefs.token ?: return
        if (prefs.pushToken == fcmToken) return
        thread(name = "push-register") {
            try {
                val r = Api(prefs.server, token).pushTarget(fcmToken)
                if (r.ok) {
                    prefs.pushToken = fcmToken
                    DebugLog.log("Push: chat alerts on")
                } else {
                    DebugLog.log("Push: server answered ${r.code}")
                }
            } catch (e: Exception) {
                DebugLog.log("Push: ${Api.problem(e)}")
            }
        }
    }
}

/** Receives chat alerts (contract `PushNote`) and shows them. */
class ChatPushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        Push.send(this, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        // Signed out on this phone: the old group's messages are not for whoever joins next.
        if (Prefs(this).token == null) return
        val d = message.data
        val title = d["title"] ?: message.notification?.title ?: "Hesh"
        val body = d["body"] ?: message.notification?.body ?: return
        Notifications.chat(this, title, body, d["url"], d["tag"] ?: "chat")
    }
}
