package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class JumpDetectorTest {
    private val jumps = mutableListOf<Pair<Long, Long>>()
    private val d = JumpDetector { t, air -> jumps += t to air }
    private var t = 1_000_000L

    /** 50 Hz samples of the given magnitude, straight down the y axis. */
    private fun run(ms: Long, g: Float) {
        val end = t + ms
        while (t < end) {
            d.onSample(t, 0f, g * 9.81f, 0f)
            t += 20
        }
    }

    @Test fun aJumpIsFreeFallEndedByALanding() {
        run(2000, 1.0f) // skiing along
        val takeoff = t
        run(600, 0.05f) // in the air
        run(100, 3.0f) // landing
        run(1000, 1.0f)
        assertEquals(1, jumps.size)
        assertEquals(takeoff, jumps[0].first)
        assertTrue("${jumps[0].second}", jumps[0].second in 560L..600L)
    }

    @Test fun aBlipMidAirDoesNotSplitTheJump() {
        run(500, 1.0f)
        run(300, 0.1f)
        run(40, 0.6f) // arm swing
        run(300, 0.1f)
        run(100, 2.5f)
        assertEquals(1, jumps.size)
        assertTrue("${jumps[0].second}", jumps[0].second in 600L..660L)
    }

    @Test fun tinyDipsAndLongFallsAreNotJumps() {
        run(500, 1.0f)
        run(60, 0.1f) // a bump in the snow
        run(500, 1.0f)
        run(5000, 0.0f) // phone thrown or dropped down a long way
        run(200, 3.0f)
        assertTrue(jumps.isEmpty())
    }

    @Test fun twoJumpsInARow() {
        run(500, 1.0f)
        run(400, 0.1f)
        run(200, 2.0f)
        run(800, 1.0f)
        run(900, 0.1f)
        run(200, 2.0f)
        assertEquals(2, jumps.size)
        assertTrue(jumps[1].second > jumps[0].second)
    }
}
