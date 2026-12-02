package cc.aaro.corduroy.core

import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Clock rules in the resort's timezone, never the phone's. A rider whose phone
 * is set to another zone still stops when the resort's day is over. A zone or
 * closing time that cannot be read is null: START is refused rather than
 * guessing UTC or 4 pm.
 */
object DayRules {
    private val HHMM = Regex("^([01][0-9]|2[0-3]):[0-5][0-9]$")

    fun zone(tz: String): ZoneId? = runCatching { ZoneId.of(tz) }.getOrNull()

    fun close(hhmm: String): LocalTime? = if (HHMM.matches(hhmm)) LocalTime.parse(hhmm) else null

    fun localDate(now: Long, zone: ZoneId): LocalDate = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()

    /** Lifts-close plus [afterMin] on [date], resort time, as UTC ms. */
    fun dayOverAt(date: LocalDate, close: LocalTime, zone: ZoneId, afterMin: Long): Long =
        ZonedDateTime.of(date, close, zone).plusMinutes(afterMin).toInstant().toEpochMilli()

    /**
     * The resort-local ski day [now] belongs to. Night skiing whose day ends
     * after midnight keeps the previous date until that day-over passes.
     */
    fun skiDay(now: Long, close: LocalTime, zone: ZoneId, afterMin: Long): LocalDate {
        val today = localDate(now, zone)
        val yesterday = today.minusDays(1)
        return if (now < dayOverAt(yesterday, close, zone, afterMin)) yesterday else today
    }

    fun parseDate(s: String): LocalDate? = runCatching { LocalDate.parse(s) }.getOrNull()

    /** "4:00 pm" style, in the resort's zone. */
    fun clockText(t: Long, zone: ZoneId): String =
        DateTimeFormatter.ofPattern("h:mm a", Locale.US).format(Instant.ofEpochMilli(t).atZone(zone)).lowercase(Locale.US)

    /** "Dec 7" style. */
    fun dateText(d: LocalDate): String = DateTimeFormatter.ofPattern("MMM d", Locale.US).format(d)
}
