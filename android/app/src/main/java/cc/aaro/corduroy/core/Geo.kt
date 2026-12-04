package cc.aaro.corduroy.core

import kotlin.math.PI
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

private const val EARTH_R = 6_371_008.8

/** Great-circle distance in meters. */
fun distanceM(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
    val p1 = lat1 * PI / 180
    val p2 = lat2 * PI / 180
    val dp = (lat2 - lat1) * PI / 180
    val dl = (lon2 - lon1) * PI / 180
    val a = sin(dp / 2) * sin(dp / 2) + cos(p1) * cos(p2) * sin(dl / 2) * sin(dl / 2)
    return 2 * EARTH_R * asin(min(1.0, sqrt(a)))
}

fun distanceM(a: Fix, b: Fix): Double = distanceM(a.lat, a.lon, b.lat, b.lon)

/**
 * A resort boundary: GeoJSON Polygon or MultiPolygon, rings of [lon, lat].
 * Each polygon is an outer ring followed by holes.
 */
class Area(val polygons: List<List<List<DoubleArray>>>) {

    init {
        require(polygons.isNotEmpty() && polygons.all { it.isNotEmpty() && it[0].size >= 3 }) {
            "boundary has no usable ring"
        }
    }

    fun contains(lat: Double, lon: Double): Boolean = polygons.any { poly ->
        ringContains(poly[0], lat, lon) && poly.drop(1).none { hole -> ringContains(hole, lat, lon) }
    }

    /**
     * A circle holding every vertex, for a platform geofence: centered on the
     * middle of the vertices' bounding box. Returns lat, lon, radius in m.
     */
    fun enclosingCircle(): Triple<Double, Double, Double> {
        val pts = polygons.flatMap { poly -> poly.flatMap { it } }
        val lat = (pts.minOf { it[1] } + pts.maxOf { it[1] }) / 2
        val lon = (pts.minOf { it[0] } + pts.maxOf { it[0] }) / 2
        val r = pts.maxOf { distanceM(lat, lon, it[1], it[0]) }
        return Triple(lat, lon, r)
    }

    /** 0 when inside, else meters to the nearest edge of the boundary. */
    fun distanceOutsideM(lat: Double, lon: Double): Double {
        if (contains(lat, lon)) return 0.0
        // Local flat projection around the point: plenty for a few km.
        val kx = EARTH_R * PI / 180 * cos(lat * PI / 180)
        val ky = EARTH_R * PI / 180
        var best = Double.MAX_VALUE
        for (poly in polygons) for (ring in poly) {
            for (i in ring.indices) {
                val a = ring[i]
                val b = ring[(i + 1) % ring.size]
                val ax = (a[0] - lon) * kx
                val ay = (a[1] - lat) * ky
                val bx = (b[0] - lon) * kx
                val by = (b[1] - lat) * ky
                best = min(best, segmentDistance(ax, ay, bx, by))
            }
        }
        return best
    }

    private fun segmentDistance(ax: Double, ay: Double, bx: Double, by: Double): Double {
        val dx = bx - ax
        val dy = by - ay
        val len2 = dx * dx + dy * dy
        val t = if (len2 == 0.0) 0.0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / len2))
        return hypot(ax + t * dx, ay + t * dy)
    }

    private fun ringContains(ring: List<DoubleArray>, lat: Double, lon: Double): Boolean {
        var inside = false
        var j = ring.size - 1
        for (i in ring.indices) {
            val xi = ring[i][0]
            val yi = ring[i][1]
            val xj = ring[j][0]
            val yj = ring[j][1]
            if ((yi > lat) != (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside
            j = i
        }
        return inside
    }
}
