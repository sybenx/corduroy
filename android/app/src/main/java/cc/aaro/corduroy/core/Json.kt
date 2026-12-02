package cc.aaro.corduroy.core

import org.json.JSONArray
import org.json.JSONObject

/** Contract JSON in and out (org.json: built into Android, a plain jar in tests). */
object Json {

    // ------------------------------------------------------------------ config

    fun parseConfig(text: String): TrackerConfig {
        val o = JSONObject(text)
        val tripO = o.optJSONObject("trip")
        val trip = tripO?.let { t ->
            val r = t.getJSONObject("resort")
            TripInfo(
                tripId = t.getString("id"),
                resortName = r.getString("name"),
                timezone = r.getString("timezone"),
                liftsClose = r.getString("lifts_close"),
                bufferM = r.optDouble("buffer_m", 0.0),
                startDate = t.getString("start_date"),
                endDate = t.getString("end_date"),
            )
        }
        val area = o.optJSONObject("boundary")?.let { runCatching { parseArea(it) }.getOrNull() }
        return TrackerConfig(
            riderId = o.optString("rider_id"),
            serverTime = o.optLong("server_time"),
            trip = trip,
            area = area,
            tunables = parseTunables(o.optJSONObject("tunables") ?: JSONObject()),
        )
    }

    fun parseTunables(o: JSONObject): Tunables {
        val d = Tunables()
        return Tunables(
            fixIntervalMs = o.optLong("fix_interval_ms", d.fixIntervalMs).coerceAtLeast(200),
            pauseAfterStillS = o.optLong("pause_after_still_s", d.pauseAfterStillS).coerceAtLeast(5),
            outsideStopS = o.optLong("outside_stop_s", d.outsideStopS).coerceAtLeast(5),
            outsideMinAccuracyM = o.optDouble("outside_min_accuracy_m", d.outsideMinAccuracyM),
            dayOverAfterMin = o.optLong("day_over_after_min", d.dayOverAfterMin),
            liveIntervalS = o.optLong("live_interval_s", d.liveIntervalS).coerceAtLeast(5),
            staleAfterS = o.optLong("stale_after_s", d.staleAfterS),
            batteryLowPct = o.optInt("battery_low_pct", d.batteryLowPct),
            batteryLowFixIntervalMs = o.optLong("battery_low_fix_interval_ms", d.batteryLowFixIntervalMs).coerceAtLeast(200),
            batteryStopPct = o.optInt("battery_stop_pct", d.batteryStopPct),
            jumpMinAirtimeMs = o.optLong("jump_min_airtime_ms", d.jumpMinAirtimeMs),
            batchMaxPoints = o.optInt("batch_max_points", d.batchMaxPoints).coerceIn(1, 100_000),
            maxChunkBytes = o.optLong("max_chunk_bytes", d.maxChunkBytes),
            stillRadiusM = o.optDouble("still_radius_m", d.stillRadiusM),
            pausedProbeS = o.optLong("paused_probe_s", d.pausedProbeS).coerceAtLeast(30),
            probeWindowS = o.optLong("probe_window_s", d.probeWindowS).coerceAtLeast(5),
        )
    }

    fun parseArea(o: JSONObject): Area {
        val coords = o.getJSONArray("coordinates")
        val polys = when (o.getString("type")) {
            "Polygon" -> listOf(rings(coords))
            "MultiPolygon" -> (0 until coords.length()).map { rings(coords.getJSONArray(it)) }
            else -> error("unknown boundary type")
        }
        return Area(polys)
    }

    private fun rings(a: JSONArray): List<List<DoubleArray>> = (0 until a.length()).map { i ->
        val ring = a.getJSONArray(i)
        (0 until ring.length()).map { j ->
            val p = ring.getJSONArray(j)
            doubleArrayOf(p.getDouble(0), p.getDouble(1))
        }
    }

    // ------------------------------------------------------------------ outgoing

    fun point(f: Fix): JSONObject = JSONObject().apply {
        put("t", f.t)
        put("lat", f.lat)
        put("lon", f.lon)
        f.alt?.takeIf { it.isFinite() }?.let { put("alt", it) }
        f.p?.takeIf { it.isFinite() && it > 0 }?.let { put("p", it) }
        f.spd?.takeIf { it.isFinite() && it >= 0 }?.let { put("spd", it) }
        f.acc?.takeIf { it.isFinite() && it >= 0 }?.let { put("acc", it) }
    }

    fun live(p: LivePing): JSONObject = JSONObject().apply {
        put("t", p.t)
        put("batt", p.batt)
        put("state", p.state.wire)
        if (p.state == TrackerState.STOPPED) p.reason?.let { put("reason", it.wire) }
        put("low_power", p.lowPower)
        p.fix?.let { put("fix", point(it)) }
    }

    fun event(e: StateEvent): JSONObject = JSONObject().apply {
        put("id", e.id)
        put("t", e.t)
        put("type", "state")
        put("state", e.state.wire)
        if (e.state == TrackerState.STOPPED) e.reason?.let { put("reason", it.wire) }
        put("low_power", e.lowPower)
    }

    // ------------------------------------------------------------------ session (local only)

    fun session(s: Session): String = JSONObject().apply {
        put("state", s.state.name)
        put("reason", s.reason)
        s.stopReason?.let { put("stopReason", it.wire) }
        put("since", s.since)
        put("startedAt", s.startedAt)
        put("localDate", s.localDate)
        put("dayOverAt", s.dayOverAt)
        put("lowPower", s.lowPower)
        put("lastMoveAt", s.lastMoveAt)
        s.anchor?.let { put("anchor", point(it)) }
        s.outsideSince?.let { put("outsideSince", it) }
        s.lastFix?.let { put("lastFix", point(it)) }
        put("lastFixAt", s.lastFixAt)
        put("lastLiveAt", s.lastLiveAt)
        s.lastBattery?.let { put("lastBattery", it) }
        put("probing", s.probing)
        put("probeStartedAt", s.probeStartedAt)
        put("nextProbeAt", s.nextProbeAt)
    }.toString()

    fun parseSession(text: String): Session {
        val o = JSONObject(text)
        return Session(
            state = runCatching { TrackerState.valueOf(o.getString("state")) }.getOrDefault(TrackerState.OFF),
            reason = o.optString("reason"),
            stopReason = StopReason.fromWire(o.optString("stopReason", "")),
            since = o.optLong("since"),
            startedAt = o.optLong("startedAt"),
            localDate = o.optString("localDate"),
            dayOverAt = o.optLong("dayOverAt"),
            lowPower = o.optBoolean("lowPower"),
            lastMoveAt = o.optLong("lastMoveAt"),
            anchor = o.optJSONObject("anchor")?.let(::parseFix),
            outsideSince = if (o.has("outsideSince")) o.getLong("outsideSince") else null,
            lastFix = o.optJSONObject("lastFix")?.let(::parseFix),
            lastFixAt = o.optLong("lastFixAt"),
            lastLiveAt = o.optLong("lastLiveAt"),
            lastBattery = if (o.has("lastBattery")) o.getInt("lastBattery") else null,
            probing = o.optBoolean("probing"),
            probeStartedAt = o.optLong("probeStartedAt"),
            nextProbeAt = o.optLong("nextProbeAt"),
        )
    }

    fun parseFix(o: JSONObject): Fix = Fix(
        t = o.getLong("t"),
        lat = o.getDouble("lat"),
        lon = o.getDouble("lon"),
        alt = if (o.has("alt")) o.getDouble("alt") else null,
        spd = if (o.has("spd")) o.getDouble("spd") else null,
        acc = if (o.has("acc")) o.getDouble("acc") else null,
        p = if (o.has("p")) o.getDouble("p") else null,
    )
}
