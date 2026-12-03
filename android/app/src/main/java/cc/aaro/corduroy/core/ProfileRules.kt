package cc.aaro.corduroy.core

/** The "You" screen's rules: which colors are free, what a name may be, and plain words for errors. */
object ProfileRules {
    /** The server's default palette, for phones that joined before the app kept the group's own. */
    val DEFAULT_PALETTE = listOf(
        "#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231", "#911eb4",
        "#42d4f4", "#f032e6", "#bfef45", "#fabed4", "#469990", "#9a6324",
    )

    data class Swatch(val color: String, val mine: Boolean, val taken: Boolean)

    /**
     * Every color the group offers, in order, marked mine or taken by
     * someone else. [othersColors] come from GET /api/group (riders other
     * than me). My color always shows, even if the palette lost it.
     */
    fun swatches(palette: List<String>?, myColor: String, othersColors: Collection<String>): List<Swatch> {
        val colors = (palette?.takeIf { it.isNotEmpty() } ?: DEFAULT_PALETTE).map { it.lowercase() }
        val all = if (myColor.lowercase() in colors) colors else listOf(myColor.lowercase()) + colors
        val taken = othersColors.map { it.lowercase() }.toSet()
        return all.map { Swatch(it, mine = it == myColor.lowercase(), taken = it != myColor.lowercase() && it in taken) }
    }

    /** Null when the name can be saved. */
    fun nameProblem(name: String): String? {
        val n = name.trim()
        return when {
            n.isEmpty() -> "Type a name."
            n.length > 32 -> "Keep it to 32 letters."
            else -> null
        }
    }

    /** Plain words for an error the server sent back (contract `Error.error`). */
    fun errorText(code: String?, httpStatus: Int): String = when {
        code == "name_taken" -> "Someone in your group already has that name. Try another."
        code == "color_taken" -> "Someone just took that color. Pick another."
        code == "too_large" || httpStatus == 413 -> "That picture is too big. Try another one."
        httpStatus == 401 -> "This phone needs to join again."
        else -> "Couldn't save that. Try again."
    }
}
