package cc.aaro.corduroy.tracker

import cc.aaro.corduroy.core.Session
import cc.aaro.corduroy.core.StopReason
import kotlinx.coroutines.flow.MutableStateFlow

/** What the service tells the screens, in-process. The saved session covers restarts. */
object StatusHub {
    /** START was refused for [reason] (low_battery, day_over) at [at]; the map shows it as a stop. */
    data class Refusal(val reason: StopReason, val at: Long)

    val session = MutableStateFlow<Session?>(null)
    val starting = MutableStateFlow(false)
    /** When the START being worked on was tapped. */
    val startingSince = MutableStateFlow(0L)
    /** The last START's refusal, until the next START. */
    val refusal = MutableStateFlow<Refusal?>(null)
    /** A plain sentence for the log and notes, like why START did not go ahead. */
    val message = MutableStateFlow<String?>(null)
    val battery = MutableStateFlow<Int?>(null)
    val serviceRunning = MutableStateFlow(false)
}
