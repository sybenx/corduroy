package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PreflightAndLeaveTest {

    /** Review fix 5: never start the location service from the background when Android would refuse it. */
    @Test fun backgroundRestartNeedsTheRightPermissions() {
        assertEquals(TrackerFault.NO_PERMISSION, Preflight.backgroundBlocker(false, false, false, 35))
        assertEquals(TrackerFault.APPROXIMATE_LOCATION, Preflight.backgroundBlocker(false, true, true, 35))
        assertEquals(TrackerFault.RESTART_BLOCKED, Preflight.backgroundBlocker(true, true, false, 34))
        assertNull("Android 13 and older restart without all-the-time", Preflight.backgroundBlocker(true, true, false, 33))
        assertNull(Preflight.backgroundBlocker(true, true, true, 36))
        assertNull(Preflight.runBlocker(true, false))
        assertEquals(TrackerFault.NO_PERMISSION, Preflight.runBlocker(false, false))
    }

    /** Review fix 6: "Join as someone else" warns before deleting anything unsent. */
    @Test fun leavingWarnsOnlyWhenSomethingIsUnsent() {
        assertNull(LeaveRules.unsentWarning(0, 0))
        assertNotNull(LeaveRules.unsentWarning(12, 0))
        assertNotNull(LeaveRules.unsentWarning(0, 2))
        assertNotNull(LeaveRules.unsentWarning(5, 1))
    }

    /** Sign out from the web's You (redesign): asks first when recording or anything is unsent. */
    @Test fun signingOutAsksOnlyWhenSomethingWouldBeLost() {
        assertNull(LeaveRules.signOutWarning(running = false, points = 0, photos = 0))
        val rec = LeaveRules.signOutWarning(running = true, points = 0, photos = 0)!!
        assertEquals("Keep recording", rec.cancel)
        val both = LeaveRules.signOutWarning(running = true, points = 3, photos = 0)!!
        assertEquals("Stop and go on", both.confirm)
        assertTrue(both.text, both.text.contains("track"))
        val unsent = LeaveRules.signOutWarning(running = false, points = 0, photos = 0, setAside = 4)!!
        assertEquals("Delete and go on", unsent.confirm)
        assertEquals("Keep it", unsent.cancel)
        val waiting = LeaveRules.signOutWarning(running = true, points = 0, photos = 0, waiting = true)!!
        assertTrue("waiting is not called recording", waiting.text.startsWith("Hesh starts recording when you reach a mountain."))
        listOf(rec, both, unsent, waiting).forEach { w -> assertFalse("no em dashes", (w.title + w.text).contains('—')) }
    }

    /** Review fix (GO round): points set aside after a 413/422 still count, and come back once a day. */
    @Test fun setAsidePointsCountAndRetryDaily() {
        assertNotNull("set-aside points alone still warn", LeaveRules.unsentWarning(0, 0, setAside = 40))
        val today = Quarantine.day(1_796_000_000_000L)
        val tag = Quarantine.tag("b-1", today)
        assertNull("not again the same day", Quarantine.dueForRetry(tag, today))
        assertEquals("b-1", Quarantine.dueForRetry(tag, today + 1))
        assertEquals("tags from 0.2.0 have no day: retry now", "4f0e9c2a-77aa", Quarantine.dueForRetry("q:4f0e9c2a-77aa", today))
        assertNull(Quarantine.dueForRetry("b-2", today))
    }

    @Test fun iso6709VideoLocations() {
        assertEquals(45.1 to -115.2, parse("+45.1000-115.2000/"))
        assertEquals(-33.8688 to 151.2093, parse("-33.8688+151.2093+012.000/"))
        assertNull(parse("garbage"))
    }

    // Same regex as MediaPrep.parseIso6709, kept free of Android classes.
    private fun parse(s: String): Pair<Double, Double>? {
        val m = Regex("^([+-]\\d+(?:\\.\\d+)?)([+-]\\d+(?:\\.\\d+)?)").find(s) ?: return null
        return m.groupValues[1].toDouble() to m.groupValues[2].toDouble()
    }
}
