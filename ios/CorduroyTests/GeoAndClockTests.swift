import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

final class GeoTests: XCTestCase {
    let b = Boundary(geoJSON: TestResort.boundary, bufferM: TestResort.bufferM)!

    func p(_ north: Double, _ east: Double) -> (lat: Double, lon: Double) { TestResort.coord(north: north, east: east) }

    func testInsideAndBuffer() {
        let c = p(0, 0)
        XCTAssertEqual(b.distanceOutside(lat: c.lat, lon: c.lon), 0)
        let edge = p(0, 1499)
        XCTAssertTrue(b.contains(lat: edge.lat, lon: edge.lon), "499 m past the edge is inside the 500 m buffer")
        let past = p(0, 1501)
        XCTAssertFalse(b.contains(lat: past.lat, lon: past.lon))
        XCTAssertEqual(b.distanceOutside(lat: past.lat, lon: past.lon), 501, accuracy: 1)
        let corner = p(1300, 1300)  // diagonal from the corner: sqrt(300^2 + 300^2) = 424 m
        XCTAssertEqual(b.distanceOutside(lat: corner.lat, lon: corner.lon), 424.3, accuracy: 1.5)
        XCTAssertTrue(b.contains(lat: corner.lat, lon: corner.lon))
    }

    func testHoleAndMultiPolygon() {
        func ring(_ half: Double, _ n0: Double = 0, _ e0: Double = 0) -> [[Double]] {
            [(-1.0, -1.0), (-1.0, 1.0), (1.0, 1.0), (1.0, -1.0), (-1.0, -1.0)].map { n, e -> [Double] in
                let c = TestResort.coord(north: n0 + n * half, east: e0 + e * half)
                return [c.lon, c.lat]
            }
        }
        // A 10 km square with a 6 km hole, plus a separate 1 km square 20 km north.
        let geo = GeoJsonPolygon(type: "MultiPolygon", polygons: [[ring(5000), ring(3000)], [ring(500, 20000, 0)]])
        let mb = Boundary(geoJSON: geo, bufferM: 500)!
        let inHoleMiddle = p(0, 0)
        XCTAssertFalse(mb.contains(lat: inHoleMiddle.lat, lon: inHoleMiddle.lon), "3 km from any edge inside the hole")
        let nearHoleEdge = p(0, 2700)
        XCTAssertTrue(mb.contains(lat: nearHoleEdge.lat, lon: nearHoleEdge.lon), "300 m inside the hole's edge")
        let inRing = p(0, 4000)
        XCTAssertEqual(mb.distanceOutside(lat: inRing.lat, lon: inRing.lon), 0)
        let second = p(20000, 0)
        XCTAssertEqual(mb.distanceOutside(lat: second.lat, lon: second.lon), 0)
    }

    func testGeoJSONDecodesPolygonAndMultiPolygon() throws {
        let poly = #"{"type":"Polygon","coordinates":[[[-140,30],[-139.9,30],[-139.9,30.1],[-140,30]]]}"#
        let g1 = try JSONDecoder().decode(GeoJsonPolygon.self, from: Data(poly.utf8))
        XCTAssertEqual(g1.polygons.count, 1)
        let multi = #"{"type":"MultiPolygon","coordinates":[[[[-140,30],[-139.9,30],[-139.9,30.1,2500],[-140,30]]],[[[-141,30],[-140.9,30],[-140.9,30.1],[-141,30]]]]}"#
        let g2 = try JSONDecoder().decode(GeoJsonPolygon.self, from: Data(multi.utf8))
        XCTAssertEqual(g2.polygons.count, 2)
        XCTAssertNotNil(Boundary(geoJSON: g2, bufferM: 0))
        let round = try JSONDecoder().decode(GeoJsonPolygon.self, from: try JSONEncoder().encode(g1))
        XCTAssertEqual(round, g1)
        XCTAssertThrowsError(try JSONDecoder().decode(GeoJsonPolygon.self, from: Data(#"{"type":"Point","coordinates":[1,2]}"#.utf8)))
    }

    func testDistance() {
        XCTAssertEqual(Geo.distance(lat1: 30, lon1: -140, lat2: 30.001, lon2: -140), 111.2, accuracy: 0.2)
    }

    func testEnclosingCircleHoldsTheBoundaryAndBuffer() {
        // Test Peak: a 2 km square, so the corners are 1414 m from the middle, plus the 500 m buffer.
        let b = Boundary(geoJSON: TestResort.boundary, bufferM: TestResort.bufferM)!
        let c = b.enclosingCircle()
        XCTAssertEqual(c.lat, TestResort.centerLat, accuracy: 1e-6)
        XCTAssertEqual(c.lon, TestResort.centerLon, accuracy: 1e-6)
        XCTAssertEqual(c.radiusM, 1414 + 500, accuracy: 5)
    }
}

final class ResortClockTests: XCTestCase {
    func testLocalDateAndDayOver() {
        let c = ResortClock(timezone: "America/Denver")
        XCTAssertTrue(c.zoneKnown)
        // 2026-12-09 05:00 UTC is still Dec 8 in Denver.
        XCTAssertEqual(c.localDate(ms(2026, 12, 9, 5, 0, tz: "UTC")), "2026-12-08")
        XCTAssertEqual(c.dayOverAt(dayOf: ms(2026, 12, 8, 9, 0), liftsClose: "16:00", afterMin: 90),
                       ms(2026, 12, 8, 17, 30))
        XCTAssertEqual(c.dayOverAt(dayOf: ms(2026, 12, 8, 9, 0), liftsClose: "15:30", afterMin: 0),
                       ms(2026, 12, 8, 15, 30))
        XCTAssertNil(c.dayOverAt(dayOf: 0, liftsClose: "4pm", afterMin: 90))
        XCTAssertNil(c.dayOverAt(dayOf: 0, liftsClose: "25:00", afterMin: 90))
        XCTAssertEqual(c.timeText(ms(2026, 12, 8, 17, 30)), "5:30 PM")
    }

    func testUnknownZoneFallsBack() {
        let c = ResortClock(timezone: "Mars/Olympus")
        XCTAssertFalse(c.zoneKnown)
        XCTAssertEqual(c.timeZone, TimeZone.current)
    }

    func testShortDate() {
        XCTAssertEqual(ResortClock.shortDate("2026-12-07"), "Dec 7")
        XCTAssertEqual(ResortClock.shortDate("junk"), "junk")
    }
}
