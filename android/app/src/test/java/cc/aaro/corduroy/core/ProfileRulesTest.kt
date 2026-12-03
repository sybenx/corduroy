package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProfileRulesTest {

    @Test fun takenColorsAreGreyedAndMineIsMarked() {
        val palette = listOf("#e6194b", "#3cb44b", "#ffe119")
        val s = ProfileRules.swatches(palette, myColor = "#3CB44B", othersColors = listOf("#e6194b"))
        assertEquals(listOf("#e6194b", "#3cb44b", "#ffe119"), s.map { it.color })
        assertTrue(s[0].taken)
        assertTrue(s[1].mine)
        assertFalse("my own color is never 'taken'", s[1].taken)
        assertFalse(s[2].taken)
    }

    @Test fun phonesWithoutASavedPaletteUseTheDefaultAndKeepTheirColor() {
        val s = ProfileRules.swatches(null, myColor = "#123456", othersColors = emptyList())
        assertEquals("#123456", s.first().color)
        assertTrue(s.first().mine)
        assertEquals(ProfileRules.DEFAULT_PALETTE.size + 1, s.size)
    }

    @Test fun namesAndErrorsInPlainWords() {
        assertNull(ProfileRules.nameProblem("Aaron"))
        assertEquals("Type a name.", ProfileRules.nameProblem("   "))
        assertEquals("Keep it to 32 letters.", ProfileRules.nameProblem("x".repeat(33)))
        assertTrue(ProfileRules.errorText("name_taken", 409).contains("already has that name"))
        assertTrue(ProfileRules.errorText("color_taken", 409).contains("took that color"))
        assertTrue(ProfileRules.errorText(null, 413).contains("too big"))
        assertEquals("Couldn't save that. Try again.", ProfileRules.errorText("server_error", 500))
    }
}
