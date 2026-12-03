package cc.aaro.corduroy.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

/**
 * The fixtures are a real Vail Resorts `FR.TerrainStatusFeed`, trimmed to a
 * few areas, runs and lifts, with made-up names of the same shape. The page
 * sets the feed twice (numbers, then words); both are kept.
 */
class ResortStatusFeedTest {
    private fun fixture(name: String) = javaClass.getResource("/status/$name")!!.readText()
    private val url = "https://www.example-resort.com/the-mountain/terrain-and-lift-status.aspx"
    private val now = 1_800_000_000_000L

    @Test
    fun normalizesTheRealSample() {
        val s = ResortStatusFeed.fromVailFeed(fixture("feed-numeric.json"), url, now)!!
        assertEquals("the page's own time", 1796267707802L, s.sourceTime)
        assertEquals(url, s.sourceUrl)
        assertEquals(4, s.lifts.size)
        assertEquals(listOf("closed", "closed", "scheduled", "scheduled"), s.lifts.map { it.status })
        assertEquals(ResortStatusFeed.Lift("Ida's Express #38", "closed", "Far Basin"), s.lifts[0])
        assertEquals(8, s.runs.size)
        val eagle = s.runs.single { it.name == "Eagle Run" }
        assertTrue(eagle.open)
        assertTrue(eagle.groomed)
        assertEquals("green", eagle.difficulty)
        assertEquals("Front Side", eagle.area)
        assertEquals("double_black", s.runs.single { it.name == "Cougar Run" }.difficulty)
        assertEquals("blue", s.runs.single { it.name == "Aspen - East" }.difficulty)
        assertEquals("black", s.runs.single { it.name == "Hawk - Lower" }.difficulty)
        assertEquals(setOf("Far Basin", "Front Side"), s.runs.map { it.area }.toSet())
        assertEquals(2, s.runs.count { it.open })
    }

    @Test
    fun bothFormsOnThePageGiveTheSameLists() {
        val numbers = ResortStatusFeed.fromVailFeed(fixture("feed-numeric.json"), url, now)!!
        val words = ResortStatusFeed.fromVailFeed(fixture("feed-strings.json"), url, now)!!
        assertEquals(numbers, words)
    }

    @Test
    fun statusAndDifficultyWords() {
        assertEquals(
            listOf("closed", "open", "hold", "scheduled", "unknown", "unknown"),
            listOf(0, 1, 2, 3, 4, 9).map { ResortStatusFeed.liftStatus(it) },
        )
        assertEquals(
            listOf("closed", "open", "hold", "hold", "scheduled", "unknown", "unknown"),
            listOf("Closed", "Open", "OnHold", "On Hold", "Scheduled", "Unknown", "Wind").map { ResortStatusFeed.liftStatus(it) },
        )
        assertEquals("unknown", ResortStatusFeed.liftStatus(null))
        assertEquals(
            listOf("unknown", "green", "blue", "black", "double_black", "park", "unknown", "double_black"),
            (0..7).map { ResortStatusFeed.difficulty(it) },
        )
        assertEquals(
            listOf("green", "blue", "black", "double_black", "park", "double_black", "unknown"),
            listOf("Green", "Blue", "Black", "DoubleBlack", "TerrainPark", "Extreme", "Unknown").map { ResortStatusFeed.difficulty(it) },
        )
    }

    @Test
    fun missingOrNullFlagsAreFalse() {
        val feed = """
            {"Date":"/Date(1796267707802)/","GroomingAreas":[{"Name":"Back Bowl","Trails":[
              {"Name":"A","Difficulty":2,"IsOpen":null,"IsGroomed":null},
              {"Name":"B","Difficulty":5,"IsOpen":true},
              {"Name":"  ","IsOpen":true},
              {"Name":"C"}]}],"Lifts":[]}
        """.trimIndent()
        val s = ResortStatusFeed.fromVailFeed(feed, null, now)!!
        assertEquals(listOf("A", "B", "C"), s.runs.map { it.name })
        assertEquals(listOf(false, true, false), s.runs.map { it.open })
        assertEquals(listOf(false, false, false), s.runs.map { it.groomed })
        assertEquals(listOf("blue", "park", "unknown"), s.runs.map { it.difficulty })
        assertTrue("no lifts on the page", s.lifts.isEmpty())
    }

    @Test
    fun liftsFromTheAreasWhenThereIsNoResortWideList() {
        val feed = """
            {"Date":"/Date(1)/","GroomingAreas":[
              {"Name":"North","Trails":[],"Lifts":[{"Id":1,"Name":"Chair #1","Status":1,"Mountain":"North"}]},
              {"Name":"South","Trails":[],"Lifts":[{"Id":1,"Name":"Chair #1","Status":1},{"Id":2,"Name":"Tow","Status":"OnHold"}]}]}
        """.trimIndent()
        val s = ResortStatusFeed.fromVailFeed(feed, null, now)!!
        assertEquals(listOf(ResortStatusFeed.Lift("Chair #1", "open", "North"), ResortStatusFeed.Lift("Tow", "hold", "South")), s.lifts)
    }

    @Test
    fun pageTimes() {
        assertEquals(1796267707802L, ResortStatusFeed.date("/Date(1796267707802)/"))
        assertEquals(1796267707802L, ResortStatusFeed.date("/Date(1796267707802-0700)/"))
        assertEquals(1796267707802L, ResortStatusFeed.date("2026-12-02T20:15:07.8024702-07:00"))
        assertEquals(1796267707000L, ResortStatusFeed.date("2026-12-02T20:15:07", ZoneId.of("America/Denver")))
        assertNull("no zone for a time without one", ResortStatusFeed.date("2026-12-02T20:15:07"))
        assertNull(ResortStatusFeed.date("yesterday"))
        assertNull(ResortStatusFeed.date(null))
        val noDate = ResortStatusFeed.fromVailFeed("""{"GroomingAreas":[{"Name":"N","Trails":[{"Name":"A","IsOpen":true}]}]}""", null, now)!!
        assertEquals("a page without a time uses the time it was read", now, noDate.sourceTime)
    }

    @Test
    fun notAFeedIsJustAPage() {
        assertNull(ResortStatusFeed.fromVailFeed("{}", url, now))
        assertNull(ResortStatusFeed.fromVailFeed("[]", url, now))
        assertNull(ResortStatusFeed.fromVailFeed("not json", url, now))
        assertNull("empty lists", ResortStatusFeed.fromVailFeed("""{"GroomingAreas":[{"Name":"X","Trails":[]}],"Lifts":[]}""", url, now))
    }

    @Test
    fun keepsToTheContractLimits() {
        val long = "x".repeat(300)
        val trails = (1..2100).joinToString(",") { """{"Name":"Run $it","IsOpen":false}""" }
        val feed = """{"GroomingAreas":[{"Name":"$long","Trails":[$trails,{"Name":"$long"}]}],"Lifts":[{"Name":"$long","Status":1}]}"""
        val s = ResortStatusFeed.fromVailFeed(feed, null, now)!!
        assertEquals(ResortStatusFeed.MAX_RUNS, s.runs.size)
        assertEquals(120, s.lifts[0].name.length)
        assertEquals(120, s.runs[0].area!!.length)
    }

    @Test
    fun jsonIsTheContractShape() {
        val s = ResortStatusFeed.fromVailFeed(fixture("feed-strings.json"), url, now)!!
        val o = JSONObject(s.toJson().toString())
        assertEquals(1796267707802L, o.getLong("source_time"))
        assertEquals(url, o.getString("source_url"))
        val lift = o.getJSONArray("lifts").getJSONObject(0)
        assertEquals(setOf("name", "status", "area"), lift.keys().asSequence().toSet())
        val run = o.getJSONArray("runs").getJSONObject(0)
        assertEquals(setOf("name", "open", "groomed", "difficulty", "area"), run.keys().asSequence().toSet())
        val bare = ResortStatusFeed.Status(5, null, listOf(ResortStatusFeed.Lift("L", "open", null)), emptyList()).toJson()
        assertFalse("no source_url when unknown", bare.has("source_url"))
        assertFalse("no area when unknown", bare.getJSONArray("lifts").getJSONObject(0).has("area"))
    }

    // ---------------------------------------------------------------- which page

    private fun resort(id: String, lat: Double, page: String?) = Json.parseResort(
        JSONObject()
            .put("id", id).put("name", id).put("timezone", "America/Boise").put("lifts_close", "16:00").put("buffer_m", 0)
            .put("status_url", page ?: JSONObject.NULL)
            .put("boundary", JSONObject("""{"type":"Polygon","coordinates":[[[-115,$lat],[-114.99,$lat],[-114.99,${lat + 0.01}],[-115,${lat + 0.01}],[-115,$lat]]]}"""))
            .toString(),
    )!!

    @Test
    fun picksTheSessionResortThenTheNearestThenTheFirst() {
        val a = resort("a", 44.0, "https://a.example/status")
        val b = resort("b", 45.0, "https://b.example/status")
        val c = resort("c", 46.0, null)
        val all = listOf(a, b, c)
        assertEquals("https://a.example/status", a.statusUrl)
        assertNull(c.statusUrl)
        assertEquals("tracking at b", b, ResortStatusFeed.pick(all, "b", 44.005, -114.995))
        assertEquals("nearest to the last fix", b, ResortStatusFeed.pick(all, null, 45.2, -114.995))
        assertEquals("a resort without a page is never picked", b, ResortStatusFeed.pick(all, "c", 46.005, -114.995))
        assertEquals("no fix: the first with a page", a, ResortStatusFeed.pick(all, null, null, null))
        assertNull(ResortStatusFeed.pick(listOf(c), null, null, null))
        // The session resort keeps its page when saved.
        assertEquals(a.statusUrl, Json.parseResort(Json.resort(a))!!.statusUrl)
    }

    @Test
    fun onlyTheStatusPageItselfIsRead() {
        assertTrue(ResortStatusFeed.samePage(url, url))
        assertTrue(ResortStatusFeed.samePage(url, "https://example-resort.com/the-mountain/terrain-and-lift-status.aspx/?tab=lifts#top"))
        assertTrue(ResortStatusFeed.samePage(url, "http://WWW.example-resort.com/the-mountain/Terrain-and-Lift-Status.aspx"))
        assertFalse("another resort's page", ResortStatusFeed.samePage(url, "https://www.other-resort.com/the-mountain/terrain-and-lift-status.aspx"))
        assertFalse("another page", ResortStatusFeed.samePage(url, "https://www.example-resort.com/plan-your-trip"))
        assertFalse(ResortStatusFeed.samePage(null, url))
        assertFalse(ResortStatusFeed.samePage(url, null))
        assertTrue(ResortStatusFeed.loadable(url, allowHttp = false))
        assertFalse(ResortStatusFeed.loadable("http://example.com", allowHttp = false))
        assertTrue(ResortStatusFeed.loadable("http://10.0.2.2:7490/status", allowHttp = true))
        assertFalse(ResortStatusFeed.loadable("javascript:alert(1)", allowHttp = true))
        assertFalse(ResortStatusFeed.loadable(null, allowHttp = true))
    }
}
