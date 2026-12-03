package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Contract 0.3.4, "Photos and videos". */
class MediaRulesTest {

    @Test fun onlyThisPhonesCamera() {
        // The camera app saved it (Android 11+ knows the owner).
        assertTrue(MediaRules.fromThisCamera("DCIM/Camera/", "com.google.android.GoogleCamera", null))
        assertTrue(MediaRules.fromThisCamera("DCIM/Camera/", "com.sec.android.app.camera", null))
        // Saved from other apps or synced from other people.
        assertFalse(MediaRules.fromThisCamera("Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/", "com.whatsapp", null))
        assertFalse(MediaRules.fromThisCamera("Pictures/Screenshots/", "com.android.systemui", null))
        assertFalse(MediaRules.fromThisCamera("DCIM/Screenshots/", null, null))
        assertFalse(MediaRules.fromThisCamera("Download/", null, true))
        assertFalse(MediaRules.fromThisCamera("Pictures/", "com.google.android.apps.photos", null))
        // Owner unknown (older Android, or a scanned file): the camera folder counts, else the EXIF camera tag.
        assertTrue(MediaRules.fromThisCamera("DCIM/Camera/", null, null))
        assertTrue(MediaRules.fromThisCamera("/storage/emulated/0/DCIM/Camera/IMG_1.jpg", null, null))
        assertTrue(MediaRules.fromThisCamera("Pictures/OpenCamera/", null, true))
        assertFalse(MediaRules.fromThisCamera("Pictures/OpenCamera/", null, false))
        assertTrue(MediaRules.needsExif("Pictures/OpenCamera/", null, "photo"))
        assertFalse(MediaRules.needsExif("DCIM/Camera/", null, "photo"))
        assertFalse(MediaRules.needsExif("Pictures/x/", "com.example", "photo"))
    }

    private val area = Area(
        listOf(
            listOf(
                listOf(
                    doubleArrayOf(-115.215, 45.090), doubleArrayOf(-115.185, 45.090),
                    doubleArrayOf(-115.185, 45.110), doubleArrayOf(-115.215, 45.110),
                    doubleArrayOf(-115.215, 45.090),
                ),
            ),
        ),
    )

    @Test fun locatedOutsideIsSkippedEntirely() {
        assertEquals(MediaRules.Placement.With(45.1, -115.2), MediaRules.placement(45.1 to -115.2, area, 500.0))
        // 300 m past the edge but inside the 500 m buffer: sent with it.
        assertTrue(MediaRules.placement(45.1 to -115.1812, area, 500.0) is MediaRules.Placement.With)
        // At the lodge 3 km away: never sent, the original would carry that location.
        assertEquals(MediaRules.Placement.Skip, MediaRules.placement(45.1 to -115.15, area, 500.0))
        // No location in the file: sent without one.
        assertEquals(MediaRules.Placement.Without, MediaRules.placement(null, area, 500.0))
        // A location but no boundary to judge it by: keep it on the phone.
        assertEquals(MediaRules.Placement.Skip, MediaRules.placement(45.1 to -115.2, null, 500.0))
    }

    /** Contract 0.5.2: track, events and previews go as they are recorded on any network; only originals wait for wifi. */
    @Test fun trackUploadsAsItGoesOnAnyNetwork() {
        assertFalse(UploadRules.trackNeedsWifi(cellToggle = false))
        assertFalse(UploadRules.trackNeedsWifi(cellToggle = true))
        assertTrue(UploadRules.originalsNeedWifi(cellToggle = false))
        assertFalse(UploadRules.originalsNeedWifi(cellToggle = true))
        // Flushed every batch_max_points or 5 minutes, whichever comes first.
        assertFalse(UploadRules.flushDue(pointsSince = 100, msSince = 60_000, batchMaxPoints = 3600))
        assertTrue(UploadRules.flushDue(pointsSince = 3600, msSince = 60_000, batchMaxPoints = 3600))
        assertTrue(UploadRules.flushDue(pointsSince = 100, msSince = UploadRules.TRACK_FLUSH_MS, batchMaxPoints = 3600))
        assertFalse("nothing new, nothing to send", UploadRules.flushDue(pointsSince = 0, msSince = 3_600_000, batchMaxPoints = 3600))
    }

    @Test fun originalsOnlyWhenTheyMayBeSentAndNeverFillingThePhone() {
        assertTrue(MediaRules.mayPrepareOriginal(unmetered = true, cellAllowed = false))
        assertTrue(MediaRules.mayPrepareOriginal(unmetered = false, cellAllowed = true))
        assertFalse(MediaRules.mayPrepareOriginal(unmetered = false, cellAllowed = false))
        val gb = 1024L * 1024 * 1024
        assertTrue(MediaRules.enoughSpace(usableBytes = 4 * gb, needBytes = 200L * 1024 * 1024))
        assertFalse(MediaRules.enoughSpace(usableBytes = gb / 2, needBytes = 100L * 1024 * 1024))
    }
}
