package cc.aaro.corduroy.core

/** "Join as someone else" wipes this phone's queue: say so first when anything is still unsent. */
object LeaveRules {
    /**
     * [points] still waiting to upload, [setAside] points the server refused
     * (kept and retried daily), [photos] still waiting. Null when nothing is lost.
     */
    fun unsentWarning(points: Int, photos: Int, setAside: Int = 0): String? {
        val track = points + setAside
        return when {
            track <= 0 && photos <= 0 -> null
            photos <= 0 -> "Some of your track hasn't uploaded yet. Joining as someone else deletes it from this phone."
            track <= 0 -> "Some photos haven't uploaded yet. Joining as someone else stops sending them."
            else -> "Some of your track and photos haven't uploaded yet. Joining as someone else deletes them from this phone."
        }
    }
}
