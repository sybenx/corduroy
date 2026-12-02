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
 * is set to another zone still stops when the resort's day is over.
 */
object DayRules {

    fun zone(tz: String): ZoneId = runCatching { ZoneId.of(tz) }.getOrDefault(ZoneId.of("UTC"))

    fun localDate(now: Long, tz: String): LocalDate = Instant.ofEpochMilli(now).atZone(zone(tz)).toLocalDate()

    /** Lifts-close plus [afterMin] on [date], resort time, as UTC ms. */
    fun dayOverAt(date: LocalDate, liftsClose: String, tz: String, afterMin: Long): Long {
        val close = runCatching { LocalTime.parse(liftsClose) }.getOrDefault(LocalTime.of(16, 0))
        return ZonedDateTime.of(date, close, zone(tz)).plusMinutes(afterMin).toInstant().toEpochMilli()
    }

    fun parseDate(s: String): LocalDate? = runCatching { LocalDate.parse(s) }.getOrNull()

    /** "4:00 pm" style, in the resort's zone. */
    fun clockText(t: Long, tz: String): String =
        DateTimeFormatter.ofPattern("h:mm a", Locale.US).format(Instant.ofEpochMilli(t).atZone(zone(tz)))
            .lowercase(Locale.US)

    /** "Dec 7" style. */
    fun dateText(d: LocalDate): String = DateTimeFormatter.ofPattern("MMM d", Locale.US).format(d)
}
