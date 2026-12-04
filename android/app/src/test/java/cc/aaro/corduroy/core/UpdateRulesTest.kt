package cc.aaro.corduroy.core

import cc.aaro.corduroy.core.UpdateRules.Release
import cc.aaro.corduroy.core.UpdateRules.Status
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateRulesTest {
    @Test
    fun openingTheAppAsksAtMostEvery15Minutes() {
        val t = 1_800_000_000_000L
        val min = 60_000L
        assertTrue(UpdateRules.checkOnOpen(t, 0)) // never asked
        assertFalse(UpdateRules.checkOnOpen(t + 14 * min, t))
        assertTrue(UpdateRules.checkOnOpen(t + 15 * min, t))
        assertTrue(UpdateRules.checkOnOpen(t + 6 * 60 * min, t))
        assertTrue(UpdateRules.checkOnOpen(t - min, t)) // the clock went back
    }

    private val abcSha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

    private fun release(code: Long, sha: String = abcSha, bytes: Long = 3) = Release(code, "0.3.3", "/corduroy.apk", bytes, sha)

    @Test
    fun onlyAHigherVersionCodeIsAnUpdate() {
        assertTrue(UpdateRules.isNewer(release(6), 5))
        assertFalse("same version", UpdateRules.isNewer(release(5), 5))
        assertFalse("older version", UpdateRules.isNewer(release(4), 5))
        assertFalse("no release on the server", UpdateRules.isNewer(null, 5))
        assertTrue("codes past Int range still compare", UpdateRules.isNewer(release(3_000_000_000L), 2_999_999_999L))
    }

    @Test
    fun parsesTheContractShape() {
        val r = UpdateRules.parse(
            """{"version_code":6,"version_name":"0.3.3","url":"/corduroy.apk","bytes":1234,"sha256":"$abcSha"}""",
        )
        assertEquals(Release(6, "0.3.3", "/corduroy.apk", 1234, abcSha), r)
        assertTrue(UpdateRules.isNewer(r, 5))
    }

    @Test
    fun sha256OfKnownInput() {
        assertEquals(abcSha, UpdateRules.sha256Hex("abc".toByteArray()))
        assertEquals(abcSha, UpdateRules.sha256Hex("abc".toByteArray().inputStream()))
        // An empty file has its own well-known hash, so a failed download never matches a real release.
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", UpdateRules.sha256Hex(ByteArray(0)))
    }

    @Test
    fun theDownloadMustMatchHashAndSize() {
        val actual = UpdateRules.sha256Hex("abc".toByteArray())
        assertTrue(UpdateRules.verified(actual, 3, release(6)))
        assertTrue("case of the expected hash does not matter", UpdateRules.verified(actual, 3, release(6, sha = abcSha.uppercase())))
        assertFalse("one character off", UpdateRules.verified(actual, 3, release(6, sha = abcSha.dropLast(1) + "e")))
        assertFalse("size differs", UpdateRules.verified(actual, 4, release(6)))
        assertTrue("no size given", UpdateRules.verified(actual, 3, release(6, bytes = 0)))
        assertFalse("malformed expected hash", UpdateRules.verified(actual, 3, release(6, sha = "abc")))
        assertFalse("empty expected hash", UpdateRules.verified("", 3, release(6, sha = "")))
    }

    @Test
    fun aDownloadSignedByAnotherKeyIsSkippedForGood() {
        val ours = "aa".repeat(32)
        val other = "bb".repeat(32)
        val rotated = "cc".repeat(32)
        assertTrue(UpdateRules.sameSigner(setOf(ours), setOf(ours)))
        assertFalse("another key", UpdateRules.sameSigner(setOf(ours), setOf(other)))
        assertFalse("signers that can't be read never match", UpdateRules.sameSigner(setOf(ours), emptySet()))
        assertFalse(UpdateRules.sameSigner(emptySet(), setOf(ours)))
        assertTrue("a rotated key that vouches for ours", UpdateRules.sameSigner(setOf(ours), setOf(rotated), setOf(ours, rotated)))
        assertFalse("a rotated key without our key in its history", UpdateRules.sameSigner(setOf(ours), setOf(rotated), setOf(rotated)))
        assertFalse("several signers must match exactly", UpdateRules.sameSigner(setOf(ours, other), setOf(ours)))

        val rel = release(9)
        assertTrue(UpdateRules.skipped(rel, 9, abcSha))
        assertTrue("case of the stored hash", UpdateRules.skipped(rel, 9, abcSha.uppercase()))
        assertFalse("a fixed upload has a new hash", UpdateRules.skipped(rel.copy(sha256 = "0".repeat(64)), 9, abcSha))
        assertFalse("another version", UpdateRules.skipped(release(10), 9, abcSha))
        assertFalse("nothing skipped yet", UpdateRules.skipped(rel, 0, null))
    }

    @Test
    fun installsAsSoonAsTheAppLeavesTheScreen() {
        val away = 60_000L
        assertTrue(UpdateRules.installOnLeave(11, 10, TrackerState.STOPPED, charging = false, msSinceOwnLaunch = away))
        assertTrue(UpdateRules.installOnLeave(11, 10, TrackerState.OFF, charging = false, msSinceOwnLaunch = away))
        assertFalse("nothing downloaded", UpdateRules.installOnLeave(0, 10, TrackerState.STOPPED, false, away))
        assertFalse("already on it", UpdateRules.installOnLeave(10, 10, TrackerState.STOPPED, false, away))
        assertFalse("recording", UpdateRules.installOnLeave(11, 10, TrackerState.RIDING, false, away))
        assertFalse("paused away from a charger", UpdateRules.installOnLeave(11, 10, TrackerState.PAUSED, false, away))
        assertTrue("paused on a charger", UpdateRules.installOnLeave(11, 10, TrackerState.PAUSED, true, away))
        assertFalse("the app just opened a picker or Settings", UpdateRules.installOnLeave(11, 10, TrackerState.STOPPED, false, 1_000))
        assertTrue(UpdateRules.installOnLeave(11, 10, TrackerState.STOPPED, false, UpdateRules.OWN_LAUNCH_GRACE_MS))
    }

    @Test
    fun neverInstallsMidRun() {
        assertTrue(UpdateRules.mayInstallNow(TrackerState.OFF, charging = false))
        assertTrue(UpdateRules.mayInstallNow(TrackerState.STOPPED, charging = false))
        assertFalse(UpdateRules.mayInstallNow(TrackerState.RIDING, charging = false))
        assertFalse("riding on a charger still waits", UpdateRules.mayInstallNow(TrackerState.RIDING, charging = true))
        assertFalse(UpdateRules.mayInstallNow(TrackerState.PAUSED, charging = false))
        assertTrue("paused on a charger", UpdateRules.mayInstallNow(TrackerState.PAUSED, charging = true))
        // Waiting (contract 0.8.0) is a run too, and never installs: on a car charger it is the drive up.
        assertFalse(UpdateRules.mayInstallNow(TrackerState.WAITING, charging = false))
        assertFalse("waiting on a charger", UpdateRules.mayInstallNow(TrackerState.WAITING, charging = true))
        assertFalse(UpdateRules.installOnLeave(11, 10, TrackerState.WAITING, false, UpdateRules.OWN_LAUNCH_GRACE_MS))
        assertFalse(UpdateRules.installOnLeave(11, 10, TrackerState.WAITING, true, UpdateRules.OWN_LAUNCH_GRACE_MS))
    }

    @Test
    fun downloadUrlIsRelativeToTheServer() {
        assertEquals("https://ski.example/corduroy.apk", UpdateRules.resolve("https://ski.example", "/corduroy.apk"))
        assertEquals("https://ski.example/corduroy.apk", UpdateRules.resolve("https://ski.example/", "corduroy.apk"))
        assertEquals("http://10.0.2.2:7490/corduroy.apk", UpdateRules.resolve("http://10.0.2.2:7490/", "/corduroy.apk"))
        assertEquals("https://files.example/a.apk", UpdateRules.resolve("https://ski.example", "https://files.example/a.apk"))
        assertEquals("https://ski.example/corduroy.apk?v=6", UpdateRules.resolve("https://ski.example", "/corduroy.apk?v=6"))
    }

    @Test
    fun statusLineWords() {
        assertEquals("Hesh 0.3.2 · Up to date", UpdateRules.statusLine("0.3.2", Status.UP_TO_DATE, null))
        assertEquals("Hesh 0.3.2 · Updating…", UpdateRules.statusLine("0.3.2", Status.UPDATING, "0.3.3"))
        assertEquals("Hesh 0.3.2", UpdateRules.statusLine("0.3.2", Status.UNKNOWN, null))
        assertEquals(
            "Hesh 0.3.2 · Updates to 0.3.3 when you stop recording",
            UpdateRules.statusLine("0.3.2", Status.WAITING_FOR_STOP, "0.3.3"),
        )
        assertEquals(
            "Hesh 0.3.2 · Updates to 0.3.3 when you close the app",
            UpdateRules.statusLine("0.3.2", Status.WAITING_FOR_CLOSE, "0.3.3"),
        )
        for (s in Status.entries) assertFalse("no em dash in $s", UpdateRules.statusLine("0.3.2", s, "0.3.3").contains('—'))
    }
}
