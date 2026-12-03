package cc.aaro.corduroy

import android.app.Application
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.tracker.Notifications

/**
 * Push (FCM) is not wired yet. When google-services.json arrives, add the
 * Firebase plugin and a FirebaseMessagingService that sends its token with
 * `PUT /api/device/push`; nothing here needs to change for that.
 */
class CorduroyApp : Application() {
    override fun onCreate() {
        super.onCreate()
        DebugLog.init(this)
        Notifications.createChannels(this)
        cc.aaro.corduroy.update.Updater.load(this)
        // A crash goes into the shared log before Android restarts the tracker.
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, e ->
            runCatching { DebugLog.log("CRASH on ${thread.name}: ${e.stackTraceToString().take(4000)}") }
            previous?.uncaughtException(thread, e)
        }
    }
}
