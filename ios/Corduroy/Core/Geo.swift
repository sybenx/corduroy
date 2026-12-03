import Foundation

enum Geo {
    static let earthRadiusM = 6_371_008.8

    /// Great-circle distance in meters.
    static func distance(lat1: Double, lon1: Double, lat2: Double, lon2: Double) -> Double {
        let p1 = lat1 * .pi / 180, p2 = lat2 * .pi / 180
        let dp = p2 - p1
        let dl = (lon2 - lon1) * .pi / 180
        let a = sin(dp / 2) * sin(dp / 2) + cos(p1) * cos(p2) * sin(dl / 2) * sin(dl / 2)
        return 2 * earthRadiusM * atan2(sqrt(a), sqrt(max(0, 1 - a)))
    }

    static func distance(_ a: Fix, _ b: Fix) -> Double {
        distance(lat1: a.lat, lon1: a.lon, lat2: b.lat, lon2: b.lon)
    }
}

/// The resort boundary plus its buffer. Inside means inside the polygon (outside its holes) or
/// within `bufferM` of its edge.
struct Boundary: Equatable {
    /// polygons -> rings -> vertices as (lon, lat)
    let polygons: [[[(lon: Double, lat: Double)]]]
    let bufferM: Double

    static func == (l: Boundary, r: Boundary) -> Bool {
        guard l.bufferM == r.bufferM, l.polygons.count == r.polygons.count else { return false }
        for (pa, pb) in zip(l.polygons, r.polygons) {
            guard pa.count == pb.count else { return false }
            for (ra, rb) in zip(pa, pb) {
                guard ra.count == rb.count else { return false }
                for (va, vb) in zip(ra, rb) where va.lon != vb.lon || va.lat != vb.lat { return false }
            }
        }
        return true
    }

    init?(geoJSON: GeoJsonPolygon, bufferM: Double) {
        var polys: [[[(lon: Double, lat: Double)]]] = []
        for poly in geoJSON.polygons {
            var rings: [[(lon: Double, lat: Double)]] = []
            for ring in poly {
                let pts = ring.compactMap { c -> (lon: Double, lat: Double)? in
                    guard c.count >= 2, c[0].isFinite, c[1].isFinite else { return nil }
                    return (lon: c[0], lat: c[1])
                }
                if pts.count >= 3 { rings.append(pts) }
            }
            if !rings.isEmpty { polys.append(rings) }
        }
        guard !polys.isEmpty else { return nil }
        self.polygons = polys
        self.bufferM = max(0, bufferM)
    }

    /// 0 when the point is inside the polygon itself, else the distance in meters to the nearest edge.
    func distanceOutside(lat: Double, lon: Double) -> Double {
        for poly in polygons where Boundary.inside(poly, lat: lat, lon: lon) { return 0 }
        // Local flat projection around the point: plenty accurate at resort scale.
        let mPerDegLat = Geo.earthRadiusM * .pi / 180
        let mPerDegLon = mPerDegLat * cos(lat * .pi / 180)
        var best = Double.infinity
        for poly in polygons {
            for ring in poly {
                var prev = ring[ring.count - 1]
                for v in ring {
                    let ax = (prev.lon - lon) * mPerDegLon, ay = (prev.lat - lat) * mPerDegLat
                    let bx = (v.lon - lon) * mPerDegLon, by = (v.lat - lat) * mPerDegLat
                    best = min(best, Boundary.originToSegment(ax, ay, bx, by))
                    prev = v
                }
            }
        }
        return best
    }

    func distanceOutside(_ f: Fix) -> Double { distanceOutside(lat: f.lat, lon: f.lon) }

    func contains(lat: Double, lon: Double) -> Bool { distanceOutside(lat: lat, lon: lon) <= bufferM }

    func contains(_ f: Fix) -> Bool { contains(lat: f.lat, lon: f.lon) }

    /// A circle holding the whole boundary plus its buffer, for a platform geofence: centered on the
    /// middle of the vertices' bounding box.
    func enclosingCircle() -> (lat: Double, lon: Double, radiusM: Double) {
        let all = polygons.flatMap { $0.flatMap { $0 } }
        let lats = all.map(\.lat), lons = all.map(\.lon)
        let lat = ((lats.min() ?? 0) + (lats.max() ?? 0)) / 2
        let lon = ((lons.min() ?? 0) + (lons.max() ?? 0)) / 2
        let r = all.map { Geo.distance(lat1: lat, lon1: lon, lat2: $0.lat, lon2: $0.lon) }.max() ?? 0
        return (lat, lon, r + bufferM)
    }

    private static func inside(_ rings: [[(lon: Double, lat: Double)]], lat: Double, lon: Double) -> Bool {
        guard let outer = rings.first, pointInRing(outer, lat: lat, lon: lon) else { return false }
        for hole in rings.dropFirst() where pointInRing(hole, lat: lat, lon: lon) { return false }
        return true
    }

    /// Even-odd ray casting in the lon/lat plane.
    private static func pointInRing(_ ring: [(lon: Double, lat: Double)], lat: Double, lon: Double) -> Bool {
        var inside = false
        var j = ring.count - 1
        for i in 0..<ring.count {
            let xi = ring[i].lon, yi = ring[i].lat
            let xj = ring[j].lon, yj = ring[j].lat
            if (yi > lat) != (yj > lat) {
                let xCross = (xj - xi) * (lat - yi) / (yj - yi) + xi
                if lon < xCross { inside.toggle() }
            }
            j = i
        }
        return inside
    }

    private static func originToSegment(_ ax: Double, _ ay: Double, _ bx: Double, _ by: Double) -> Double {
        let dx = bx - ax, dy = by - ay
        let len2 = dx * dx + dy * dy
        var t = 0.0
        if len2 > 0 { t = max(0, min(1, -(ax * dx + ay * dy) / len2)) }
        let px = ax + t * dx, py = ay + t * dy
        return (px * px + py * py).squareRoot()
    }
}
