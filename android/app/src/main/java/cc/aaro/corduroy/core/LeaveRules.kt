package cc.aaro.corduroy.core

/**
 * "Join as someone else" and "Leave the group" sign this phone out: it stops
 * the tracker and wipes the phone's queue. Say so first when anything is
 * recording or still unsent.
 */
object LeaveRules {
    /** A question before signing out: [confirm] goes ahead, [cancel] keeps things as they are. */
    data class Warning(val title: String, val text: String, val confirm: String, val cancel: String)

    /**
     * [points] still waiting to upload, [setAside] points the server refused
     * (kept and retried daily), [photos] still waiting. Null when nothing is lost.
     */
    fun unsentWarning(points: Int, photos: Int, setAside: Int = 0): String? {
        val track = points + setAside
        return when {
            track <= 0 && photos <= 0 -> null
            photos <= 0 -> "Some of your track hasn't uploaded yet. Going on deletes it from this phone."
            track <= 0 -> "Some photos haven't uploaded yet. Going on stops sending them."
            else -> "Some of your track and photos haven't uploaded yet. Going on deletes them from this phone."
        }
    }

    /**
     * What to ask before signing out; null when nothing is recording or unsent.
     * [waiting]: started, but not at a mountain yet.
     */
    fun signOutWarning(running: Boolean, points: Int, photos: Int, setAside: Int = 0, waiting: Boolean = false): Warning? {
        val unsent = unsentWarning(points, photos, setAside)
        return when {
            running -> Warning(
                "Stop recording?",
                (if (waiting) "Hesh starts recording when you reach a mountain." else "Hesh is recording right now.") +
                    " Going on stops it." + (unsent?.let { " $it" } ?: ""),
                "Stop and go on",
                "Keep recording",
            )
            unsent != null -> Warning("Delete what hasn't uploaded?", "$unsent Connect to the internet first to keep it.", "Delete and go on", "Keep it")
            else -> null
        }
    }
}
