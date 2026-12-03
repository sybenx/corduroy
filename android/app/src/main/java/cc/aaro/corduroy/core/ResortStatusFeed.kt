package cc.aaro.corduroy.core

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId

/**
 * "Runs and lifts" (contract 0.7.0). When someone opens their resort's own
 * status page in the app, the lists that page already carries are read and
 * shared with the group as `ResortStatusIn`.
 *
 * Vail Resorts pages set `FR.TerrainStatusFeed`, and set it twice: first
 * with numbers (lift Status 0 closed, 1 open, 2 on hold, 3 scheduled,
 * 4 unknown; Difficulty 1 green, 2 blue, 3 black, 4 double black, 5 park;
 * Date "/Date(ms)/"), then with words ("Closed", "Scheduled", "DoubleBlack",
 * "TerrainPark", an ISO date). The page keeps the second, so both are read.
 */
object ResortStatusFeed {
    const val MAX_LIFTS = 500
    const val MAX_RUNS = 2000
    const val MAX_NAME = 120

    /** Run in the page: the feed as JSON text, or null when the page has none. */
    const val READ_JS =
        "(function(){try{var f=window.FR&&window.FR.TerrainStatusFeed;return f?JSON.stringify(f):null}catch(e){return null}})()"

    data class Lift(val name: String, val status: String, val area: String?)
    data class Run(val name: String, val open: Boolean, val groomed: Boolean, val difficulty: String, val area: String?)

    data class Status(val sourceTime: Long, val sourceUrl: String?, val lifts: List<Lift>, val runs: List<Run>) {
        /** The contract's `ResortStatusIn`. */
        fun toJson(): JSONObject = JSONObject().apply {
            put("source_time", sourceTime)
            sourceUrl?.let { put("source_url", it) }
            put("lifts", JSONArray().apply {
                lifts.forEach { l ->
                    put(JSONObject().put("name", l.name).put("status", l.status).apply { l.area?.let { put("area", it) } })
                }
            })
            put("runs", JSONArray().apply {
                runs.forEach { r ->
                    put(
                        JSONObject().put("name", r.name).put("open", r.open).put("groomed", r.groomed)
                            .put("difficulty", r.difficulty).apply { r.area?.let { put("area", it) } },
                    )
                }
            })
        }
    }

    /**
     * The feed's JSON text as `ResortStatusIn`, or null when it is not a feed
     * this knows (nothing is shared then; it stays a normal page view).
     * [now] stands in for a missing or unreadable date; [zone] reads a date
     * written without an offset.
     */
    fun fromVailFeed(json: String, sourceUrl: String?, now: Long, zone: ZoneId? = null): Status? {
        val o = runCatching { JSONObject(json) }.getOrNull() ?: return null
        val areas = o.optJSONArray("GroomingAreas")
        val topLifts = o.optJSONArray("Lifts")
        if (areas == null && topLifts == null) return null

        val runs = ArrayList<Run>()
        val areaLifts = ArrayList<Lift>()
        val seenAreaLifts = HashSet<String>()
        for (i in 0 until (areas?.length() ?: 0)) {
            val ga = areas!!.optJSONObject(i) ?: continue
            val area = text(ga.opt("Name"))
            val trails = ga.optJSONArray("Trails")
            for (j in 0 until (trails?.length() ?: 0)) {
                val t = trails!!.optJSONObject(j) ?: continue
                val name = text(t.opt("Name")) ?: continue
                runs += Run(name, bool(t.opt("IsOpen")), bool(t.opt("IsGroomed")), difficulty(t.opt("Difficulty")), area)
            }
            val lifts = ga.optJSONArray("Lifts")
            for (j in 0 until (lifts?.length() ?: 0)) {
                val l = lifts!!.optJSONObject(j) ?: continue
                val name = text(l.opt("Name")) ?: continue
                if (seenAreaLifts.add(l.opt("Id")?.toString() ?: name)) {
                    areaLifts += Lift(name, liftStatus(l.opt("Status")), text(l.opt("Mountain")) ?: area)
                }
            }
        }
        // The resort-wide lift list names each lift's area; the per-area lists are the fallback.
        val lifts = ArrayList<Lift>()
        for (i in 0 until (topLifts?.length() ?: 0)) {
            val l = topLifts!!.optJSONObject(i) ?: continue
            val name = text(l.opt("Name")) ?: continue
            lifts += Lift(name, liftStatus(l.opt("Status")), text(l.opt("Mountain")))
        }
        val allLifts = lifts.ifEmpty { areaLifts }
        if (allLifts.isEmpty() && runs.isEmpty()) return null
        return Status(
            sourceTime = date(o.opt("Date"), zone) ?: now,
            sourceUrl = sourceUrl,
            lifts = allLifts.take(MAX_LIFTS),
            runs = runs.take(MAX_RUNS),
        )
    }

    /** Lift Status, as a number or a word. */
    fun liftStatus(v: Any?): String = when (v) {
        is Number -> when (v.toInt()) {
            0 -> "closed"
            1 -> "open"
            2 -> "hold"
            3 -> "scheduled"
            else -> "unknown"
        }
        is String -> when (v.lowercase().filter { it.isLetterOrDigit() }) {
            "0", "closed" -> "closed"
            "1", "open" -> "open"
            "2", "hold", "onhold" -> "hold"
            "3", "scheduled" -> "scheduled"
            else -> "unknown"
        }
        else -> "unknown"
    }

    /** Trail Difficulty, as a number or a word. Extreme terrain (7) counts as double black. */
    fun difficulty(v: Any?): String = when (v) {
        is Number -> when (v.toInt()) {
            1 -> "green"
            2 -> "blue"
            3 -> "black"
            4, 7 -> "double_black"
            5 -> "park"
            else -> "unknown"
        }
        is String -> when (v.lowercase().filter { it.isLetterOrDigit() }) {
            "1", "green", "beginner", "easiest" -> "green"
            "2", "blue", "intermediate", "moredifficult" -> "blue"
            "3", "black", "advanced", "mostdifficult" -> "black"
            "4", "7", "doubleblack", "expert", "extreme" -> "double_black"
            "5", "park", "terrainpark" -> "park"
            else -> "unknown"
        }
        else -> "unknown"
    }

    /** "/Date(ms)/" (optionally with an offset), or ISO 8601 with or without one. */
    fun date(v: Any?, zone: ZoneId? = null): Long? {
        val s = (v as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        Regex("""^/Date\((-?\d+)([+-]\d{4})?\)/$""").find(s)?.let { return it.groupValues[1].toLongOrNull() }
        runCatching { return OffsetDateTime.parse(s).toInstant().toEpochMilli() }
        if (zone != null) runCatching { return LocalDateTime.parse(s).atZone(zone).toInstant().toEpochMilli() }
        return null
    }

    private fun bool(v: Any?): Boolean = when (v) {
        is Boolean -> v
        is String -> v.equals("true", ignoreCase = true)
        is Number -> v.toInt() != 0
        else -> false // null (JSONObject.NULL) or missing
    }

    private fun text(v: Any?): String? {
        val s = (v as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return if (s.length > MAX_NAME) s.take(MAX_NAME).trimEnd() else s
    }

    // ---------------------------------------------------------------- which page

    /**
     * The resort whose page "Runs and lifts" opens: the session resort while
     * tracking, else the one nearest the last place the phone recorded, else
     * the first with a page. Only resorts with a status page count.
     */
    fun pick(resorts: List<ResortInfo>, sessionResortId: String?, lat: Double?, lon: Double?): ResortInfo? {
        val withPage = resorts.filter { !it.statusUrl.isNullOrBlank() }
        if (withPage.isEmpty()) return null
        sessionResortId?.let { id -> withPage.firstOrNull { it.id == id }?.let { return it } }
        if (lat != null && lon != null) {
            withPage.mapNotNull { r -> r.pastEdgeM(lat, lon)?.let { r to it } }.minByOrNull { it.second }?.let { return it.first }
        }
        return withPage.first()
    }

    /**
     * True when [url] is the status page itself (scheme, "www.", a trailing
     * slash, query and fragment aside). The feed is only read there, so a
     * link to a neighbouring resort's page is never shared as this one's.
     */
    fun samePage(statusUrl: String?, url: String?): Boolean {
        val a = key(statusUrl) ?: return false
        return a == key(url)
    }

    private fun key(url: String?): String? = runCatching {
        val u = URI(url!!.trim())
        val host = u.host?.lowercase()?.removePrefix("www.") ?: return null
        host + (u.path ?: "").trimEnd('/').lowercase()
    }.getOrNull()

    /** Only real web pages load: https, or http in test builds. */
    fun loadable(url: String?, allowHttp: Boolean): Boolean {
        val s = url?.trim()?.lowercase() ?: return false
        return s.startsWith("https://") || (allowHttp && s.startsWith("http://"))
    }
}
