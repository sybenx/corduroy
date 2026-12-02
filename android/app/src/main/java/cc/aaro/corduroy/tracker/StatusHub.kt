package cc.aaro.corduroy.tracker

import cc.aaro.corduroy.core.Session
import kotlinx.coroutines.flow.MutableStateFlow

/** What the service tells the screens, in-process. The saved session covers restarts. */
object StatusHub {
    val session = MutableStateFlow<Session?>(null)
    val starting = MutableStateFlow(false)
    /** A plain sentence for the main screen, like why START did not go ahead. */
    val message = MutableStateFlow<String?>(null)
    val battery = MutableStateFlow<Int?>(null)
    val serviceRunning = MutableStateFlow(false)
}
