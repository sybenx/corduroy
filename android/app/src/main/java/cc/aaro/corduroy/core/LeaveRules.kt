package cc.aaro.corduroy.core

/** "Join as someone else" wipes this phone's queue: say so first when anything is still unsent. */
object LeaveRules {
    fun unsentWarning(points: Int, photos: Int): String? = when {
        points <= 0 && photos <= 0 -> null
        photos <= 0 -> "Some of your track hasn't uploaded yet. Joining as someone else deletes it from this phone."
        points <= 0 -> "Some photos haven't uploaded yet. Joining as someone else stops sending them."
        else -> "Some of your track and photos haven't uploaded yet. Joining as someone else deletes them from this phone."
    }
}
