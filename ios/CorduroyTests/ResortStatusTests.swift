import Foundation
import XCTest
#if canImport(JavaScriptCore)
import JavaScriptCore
#endif
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// Contract 0.7.0: reading a resort's status page into `ResortStatusIn`, and which resort's page
/// Runs and lifts opens.
final class ResortStatusTests: XCTestCase {
    /// When the page was loaded in these tests: a few minutes after the feed's own time.
    let loadedAt: Int64 = 1_796_268_000_000
    let denver = TimeZone(identifier: "America/Denver")
    let page = "https://status.example.com/lifts"

    private func read(_ json: String, loadedAt: Int64? = nil) -> ResortStatusIn? {
        TerrainStatusFeed.read(json: json, sourceURL: page, loadedAt: loadedAt ?? self.loadedAt, timeZone: denver)
    }

    // MARK: - The Vail feed (numbers)

    func testVailSampleNormalizes() throws {
        let s = try XCTUnwrap(read(Samples.vail))
        XCTAssertEqual(s.sourceTime, 1_796_267_707_802, "the page's own as-of time, not when it loaded")
        XCTAssertEqual(s.sourceUrl, page)

        // Top-level Lifts, each listed once although the areas list them too.
        XCTAssertEqual(s.lifts, [
            .init(name: "Highline Express #10", status: .closed, area: "Golden Peak"),
            .init(name: "Riva Bahn Express #6", status: .closed, area: "Golden Peak"),
            .init(name: "Mountaintop Express #4", status: .scheduled, area: "Mid-Vail"),
            .init(name: "Wildwood Express #3", status: .closed, area: "Mid-Vail"),
        ])

        // Every trail of every grooming area, in page order; the empty summer area adds nothing.
        XCTAssertEqual(s.runs, [
            .init(name: "12 to 1 Connector", open: false, groomed: false, difficulty: .green, area: "Golden Peak"),
            .init(name: "Brisk Walk", open: false, groomed: false, difficulty: .green, area: "Golden Peak"),
            .init(name: "Brisk Walk - Lower", open: false, groomed: false, difficulty: .green, area: "Golden Peak"),
            .init(name: "Pony Express - Lower", open: false, groomed: false, difficulty: .blue, area: "Golden Peak"),
            .init(name: "Fall Line - Race Trail", open: false, groomed: false, difficulty: .black, area: "Golden Peak"),
            .init(name: "Golden Peak Terrain Park", open: false, groomed: false, difficulty: .park, area: "Golden Peak"),
            .init(name: "Gitalong Road - Middle", open: true, groomed: true, difficulty: .green, area: "Mid-Vail"),
            .init(name: "Lionsway - Upper", open: true, groomed: true, difficulty: .green, area: "Mid-Vail"),
            .init(name: "Ramshorn - Lower", open: true, groomed: true, difficulty: .blue, area: "Mid-Vail"),
            .init(name: "Avanti - Middle", open: false, groomed: false, difficulty: .black, area: "Mid-Vail"),
            .init(name: "Prima - Upper", open: false, groomed: false, difficulty: .doubleBlack, area: "Mid-Vail"),
            .init(name: "Avanti Terrain Park", open: false, groomed: false, difficulty: .park, area: "Mid-Vail"),
        ])
    }

    func testSentAsTheContractSpellsIt() throws {
        let s = try XCTUnwrap(read(Samples.vail))
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: APIClient.encoder().encode(s)) as? [String: Any])
        XCTAssertEqual(Set(body.keys), ["source_time", "source_url", "lifts", "runs"])
        XCTAssertEqual(body["source_time"] as? Int64, 1_796_267_707_802)
        let lift = try XCTUnwrap((body["lifts"] as? [[String: Any]])?.first)
        XCTAssertEqual(lift["name"] as? String, "Highline Express #10")
        XCTAssertEqual(lift["status"] as? String, "closed")
        XCTAssertEqual(lift["area"] as? String, "Golden Peak")
        let runs = try XCTUnwrap(body["runs"] as? [[String: Any]])
        XCTAssertEqual(Set(runs[0].keys), ["name", "open", "groomed", "difficulty", "area"], "groomed always sent")
        XCTAssertEqual(runs.map { $0["difficulty"] as? String }.filter { $0 == "double_black" }.count, 1)
        XCTAssertEqual(runs.filter { $0["open"] as? Bool == true }.count, 3)
    }

    // MARK: - The same page's second copy (names), which the page is left holding

    func testNamedCopyReadsTheSame() throws {
        let s = try XCTUnwrap(read(Samples.vailNamed))
        XCTAssertEqual(s.sourceTime, 1_796_267_707_802, "ISO with an offset and seven decimals")
        XCTAssertEqual(s.lifts, [
            .init(name: "Mountaintop Express #4", status: .scheduled, area: "Mid-Vail"),
            .init(name: "Wildwood Express #3", status: .closed, area: "Mid-Vail"),
        ])
        XCTAssertEqual(s.runs, [
            .init(name: "Gitalong Road - Middle", open: true, groomed: true, difficulty: .green, area: "Mid-Vail"),
            .init(name: "Prima - Upper", open: false, groomed: false, difficulty: .doubleBlack, area: "Mid-Vail"),
            .init(name: "Avanti Terrain Park", open: false, groomed: false, difficulty: .park, area: "Mid-Vail"),
        ])
        // Both copies of the page agree.
        let numbers = try XCTUnwrap(read(Samples.vail))
        for run in s.runs { XCTAssertTrue(numbers.runs.contains(run), run.name) }
        for lift in s.lifts { XCTAssertTrue(numbers.lifts.contains(lift), lift.name) }
    }

    func testExtremeGatesNullsAndOpenLift() throws {
        // As on other Vail Resorts pages: extreme terrain, an access gate, a null IsGroomed / IsOpen.
        let json = """
        {"Date": "2026-12-02T20:21:38.3852156-07:00", "GroomingAreas": [
          {"Id": 1, "Name": "Peak 8 Imperial", "Trails": [
            {"Id": 2467, "Name": "Lake Chutes", "Difficulty": "Extreme", "IsOpen": false, "IsGroomed": null, "TrailType": "Skiing"},
            {"Id": 13547, "Name": "Lake Chutes Gate", "Difficulty": "Unknown", "IsOpen": false, "IsGroomed": false, "TrailType": "Unknown"},
            {"Id": 3, "Name": "  Spaced Out  ", "Difficulty": 7, "IsOpen": null},
            {"Id": 4, "Name": "", "Difficulty": 1, "IsOpen": true},
            {"Id": 5, "Difficulty": 1, "IsOpen": true}
          ], "Lifts": []}],
         "Lifts": [{"Id": 4855, "Name": "Skyway Gondola", "Status": "Open", "Mountain": "OBX/Saddleback/Sun Peak"},
                   {"Id": 9, "Name": "Held Lift", "Status": "OnHold", "Mountain": ""}],
         "IsSuccessful": true}
        """
        let s = try XCTUnwrap(read(json))
        XCTAssertEqual(s.sourceTime, 1_796_268_098_385)
        XCTAssertEqual(s.runs, [
            .init(name: "Lake Chutes", open: false, groomed: false, difficulty: .doubleBlack, area: "Peak 8 Imperial"),
            .init(name: "Lake Chutes Gate", open: false, groomed: false, difficulty: .unknown, area: "Peak 8 Imperial"),
            .init(name: "Spaced Out", open: false, groomed: false, difficulty: .doubleBlack, area: "Peak 8 Imperial"),
        ], "nameless trails are skipped, names trimmed, nulls are false")
        XCTAssertEqual(s.lifts, [
            .init(name: "Skyway Gondola", status: .open, area: "OBX/Saddleback/Sun Peak"),
            .init(name: "Held Lift", status: .hold, area: nil),
        ])
    }

    func testEveryStatusAndDifficulty() {
        let statuses: [(Any, LiftStatus)] = [
            (0, .closed), (1, .open), (2, .hold), (3, .scheduled), (4, .unknown), (9, .unknown), ("2", .hold),
            ("Closed", .closed), ("Open", .open), ("OnHold", .hold), ("On-Hold", .hold), ("Hold", .hold),
            ("Scheduled", .scheduled), ("Unknown", .unknown), ("Snowing", .unknown), (NSNull(), .unknown), (true, .unknown),
        ]
        for (raw, want) in statuses {
            XCTAssertEqual(TerrainStatusFeed.liftStatus(raw), want, "\(raw)")
        }
        XCTAssertEqual(TerrainStatusFeed.liftStatus(nil), .unknown)
        let difficulties: [(Any, RunDifficulty)] = [
            (0, .unknown), (1, .green), (2, .blue), (3, .black), (4, .doubleBlack), (5, .park), (6, .unknown),
            (7, .doubleBlack), ("Green", .green), ("Blue", .blue), ("Black", .black), ("DoubleBlack", .doubleBlack),
            ("Double Black", .doubleBlack), ("TerrainPark", .park), ("Terrain Park", .park), ("Extreme", .doubleBlack),
            ("Unknown", .unknown), ("Purple", .unknown), (NSNull(), .unknown),
        ]
        for (raw, want) in difficulties {
            XCTAssertEqual(TerrainStatusFeed.difficulty(raw), want, "\(raw)")
        }
    }

    // MARK: - Times

    func testTimes() {
        func t(_ v: Any?) -> Int64? { TerrainStatusFeed.sourceTime(v, timeZone: denver) }
        XCTAssertEqual(t("/Date(1796267707802)/"), 1_796_267_707_802)
        XCTAssertEqual(t("\\/Date(1796267707802)\\/"), 1_796_267_707_802)
        XCTAssertEqual(t("/Date(1796267707802-0700)/"), 1_796_267_707_802, "the offset changes nothing")
        XCTAssertEqual(t("2026-12-02T20:15:07.8024702-07:00"), 1_796_267_707_802)
        XCTAssertEqual(t("2026-12-03T03:15:07.802Z"), 1_796_267_707_802)
        XCTAssertEqual(t("2026-12-03T03:15:07+0000"), 1_796_267_707_000)
        XCTAssertEqual(t("2026-12-02T20:15:07"), 1_796_267_707_000, "no offset: the resort's own time")
        XCTAssertEqual(t(1_796_267_707_802), 1_796_267_707_802)
        XCTAssertEqual(t(1_796_267_707), 1_796_267_707_000, "seconds")
        let bad: [Any?] = ["", "soon", "/Date()/", "2026-13-02T20:15:07Z", "/Date(12)/", nil, NSNull(), true]
        for b in bad {
            XCTAssertNil(t(b), "\(String(describing: b))")
        }
    }

    func testPageTimeThatDoesNotReadUsesTheLoadTime() throws {
        let s = try XCTUnwrap(read(Samples.vail.replacingOccurrences(of: #"\/Date(1796267707802)\/"#, with: "yesterday")))
        XCTAssertEqual(s.sourceTime, loadedAt)
        let ahead = try XCTUnwrap(read(Samples.vail, loadedAt: 1_796_000_000_000))
        XCTAssertEqual(ahead.sourceTime, 1_796_000_000_000, "a page days ahead of the phone: the phone's time")
    }

    // MARK: - Nothing to share

    func testNothingToShare() {
        XCTAssertNil(read(""))
        XCTAssertNil(read("null"))
        XCTAssertNil(read("[1, 2]"))
        XCTAssertNil(read("{not json"))
        XCTAssertNil(read(#"{"Date": "/Date(1796267707802)/", "GroomingAreas": [], "Lifts": []}"#))
        XCTAssertNil(read(#"{"Date": "/Date(1796267707802)/", "GroomingAreas": [{"Name": "A", "Trails": [{"Name": "x", "IsOpen": true}]}], "IsSuccessful": false}"#),
                     "the page says its feed failed")
        XCTAssertNotNil(read(#"{"GroomingAreas": [{"Name": "A", "Trails": [{"Name": "x", "IsOpen": true}]}], "IsSuccessful": null}"#))
    }

    // MARK: - Limits and odd shapes

    func testLiftsOnlyUnderTheirAreas() throws {
        let json = """
        {"Date": "/Date(1796267707802)/", "GroomingAreas": [
          {"Name": "North", "Trails": [], "Lifts": [{"Id": 1, "Name": "North Chair", "Status": 1},
                                                    {"Id": 1, "Name": "North Chair", "Status": 1}]},
          {"Name": "South", "Trails": [], "Lifts": [{"Name": "South Chair", "Status": 2, "Mountain": "South Side"},
                                                    {"Name": "South Chair", "Status": 2, "Mountain": "South Side"}]}]}
        """
        let s = try XCTUnwrap(read(json))
        XCTAssertEqual(s.lifts, [
            .init(name: "North Chair", status: .open, area: "North"),
            .init(name: "South Chair", status: .hold, area: "South Side"),
        ], "the area's name when a lift has no Mountain; listed twice, sent once")
    }

    func testContractLimits() throws {
        let long = String(repeating: "x", count: 300)
        let trails = (0..<2100).map { #"{"Name": "Run \#($0)", "Difficulty": 1, "IsOpen": true}"# }.joined(separator: ",")
        let lifts = (0..<600).map { #"{"Id": \#($0), "Name": "Lift \#($0)", "Status": 1}"# }.joined(separator: ",")
        let json = """
        {"Date": "/Date(1796267707802)/", "Lifts": [{"Name": "\(long)", "Status": 1, "Mountain": "\(long)"}, \(lifts)],
         "GroomingAreas": [{"Name": "\(long)", "Trails": [\(trails)]}]}
        """
        let s = try XCTUnwrap(read(json))
        XCTAssertEqual(s.lifts.count, ResortStatusIn.maxLifts)
        XCTAssertEqual(s.runs.count, ResortStatusIn.maxRuns)
        XCTAssertEqual(s.lifts[0].name.count, 120)
        XCTAssertEqual(s.lifts[0].area?.count, 120)
        XCTAssertEqual(s.runs[0].area?.count, 120)
        XCTAssertNil(read(String(repeating: " ", count: TerrainStatusFeed.maxBytes + 1)))
    }

    // MARK: - The script, run against a page like the real one

    #if canImport(JavaScriptCore)
    func testScriptReadsWhatThePageWasLeftHolding() throws {
        let js = try XCTUnwrap(JSContext())
        js.evaluateScript("var window = this; window.FR = window.FR || {};")
        XCTAssertEqual(js.evaluateScript(TerrainStatusFeed.script)?.toString(), "", "no feed yet")
        // The page sets the feed twice, numbers first, then names.
        js.evaluateScript("FR.TerrainStatusFeed = \(Samples.vail);")
        js.evaluateScript("FR.TerrainStatusFeed = \(Samples.vailNamed);")
        let text = try XCTUnwrap(js.evaluateScript(TerrainStatusFeed.script)?.toString())
        let s = try XCTUnwrap(read(text))
        XCTAssertEqual(s, read(Samples.vailNamed))
        XCTAssertEqual(s.lifts.count, 2)

        let bare = try XCTUnwrap(JSContext())
        bare.evaluateScript("var window = this;")
        XCTAssertEqual(bare.evaluateScript(TerrainStatusFeed.script)?.toString(), "", "a page that is not a Vail Resorts page")
    }
    #endif

    // MARK: - Which page

    func testStatusPageAddress() {
        XCTAssertEqual(StatusPage.url(" https://status.example.com/lifts ")?.absoluteString, "https://status.example.com/lifts")
        XCTAssertNotNil(StatusPage.url("http://127.0.0.1:8797/test/status-page"))
        XCTAssertNil(StatusPage.url("http://status.example.com/lifts"), "https only off this computer")
        for bad in [nil, "", "status.example.com", "javascript:alert(1)", "file:///etc/hosts", "https://"] {
            XCTAssertNil(StatusPage.url(bad), "\(String(describing: bad))")
        }
    }

    func testWhichResortsPage() {
        var near = TestResort.resort()
        near.statusUrl = "https://near.example.com/status"
        var far = TestResort.resort(id: TestResort.farID, name: "Far Peak")
        far.statusUrl = "https://far.example.com/status"
        let nearR = TestResort.trackerResort(near)
        let farR = TestResort.trackerResort(far, boundary: TestResort.square(north: 20_000, east: 0, half: 1000))
        let atNear = fix(north: 0, east: 0)
        let atFar = fix(north: 20_000, east: 0)

        // Not tracking: the nearest one with a page.
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, farR], session: nil, tracking: false, near: atNear)?.resort.name, "Test Peak")
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, farR], session: nil, tracking: false, near: atFar)?.resort.name, "Far Peak")
        // No position: the one last ridden, else the first.
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, farR], session: farR, tracking: false, near: nil)?.resort.name, "Far Peak")
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, farR], session: nil, tracking: false, near: nil)?.resort.name, "Test Peak")
        // Tracking: the session's resort, wherever the phone was last.
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, farR], session: farR, tracking: true, near: atNear)?.url.host, "far.example.com")

        // Tracking at a resort without a page: no button, even though another resort has one.
        var plain = far
        plain.statusUrl = nil
        let plainR = TestResort.trackerResort(plain, boundary: farR.boundary)
        XCTAssertNil(StatusPage.pick(resorts: [nearR, plainR], session: plainR, tracking: true, near: atFar))
        // Not tracking, the nearest has no page: the nearest one that has.
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, plainR], session: nil, tracking: false, near: atFar)?.resort.name, "Test Peak")
        // No resort has a page.
        var bare = near
        bare.statusUrl = nil
        XCTAssertNil(StatusPage.pick(resorts: [TestResort.trackerResort(bare), plainR], session: nil, tracking: false, near: atNear))

        // The session's copy is old: the page set since then (in the fresh config) counts.
        var oldCopy = farR
        oldCopy.resort.statusUrl = nil
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, farR], session: oldCopy, tracking: true, near: nil)?.url.host, "far.example.com")

        // A hidden test area only counts as the session's own.
        var hidden = far
        hidden.hidden = true
        let hiddenR = TestResort.trackerResort(hidden, boundary: farR.boundary)
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, hiddenR], session: nil, tracking: false, near: atFar)?.resort.name, "Test Peak")
        XCTAssertEqual(StatusPage.pick(resorts: [nearR, hiddenR], session: hiddenR, tracking: true, near: atFar)?.resort.name, "Far Peak")
    }

    func testResortSummaryReadsTheNewFields() throws {
        let with = #"{"id": "r1", "name": "Test Peak", "timezone": "America/Denver", "lifts_close": "16:00", "buffer_m": 500, "package_version": "1", "hidden": true, "status_url": "https://status.example.com/lifts"}"#
        let r = try JSONDecoder().decode(ResortSummary.self, from: Data(with.utf8))
        XCTAssertEqual(r.statusUrl, "https://status.example.com/lifts")
        XCTAssertEqual(r.hidden, true)
        let without = #"{"id": "r1", "name": "Test Peak", "timezone": "America/Denver", "lifts_close": "16:00", "buffer_m": 500, "package_version": "1", "status_url": null}"#
        let o = try JSONDecoder().decode(ResortSummary.self, from: Data(without.utf8))
        XCTAssertNil(o.statusUrl)
        XCTAssertNil(o.hidden)
    }

    private func fix(north: Double, east: Double) -> Fix {
        let c = TestResort.coord(north: north, east: east)
        return Fix(t: loadedAt, lat: c.lat, lon: c.lon, alt: nil, p: nil, spd: nil, acc: 10, spdAcc: nil)
    }
}

/// Trimmed from a real `FR.TerrainStatusFeed` (Vail, 2026-12-02): three grooming areas (one empty),
/// six trails each covering every difficulty, open and groomed or not, and their lifts both in the
/// top-level list and under their areas, as the page has them.
enum Samples {
    static let vail = ##"""
    {
      "Date": "\/Date(1796267707802)\/",
      "ResortId": 15,
      "GroomingAreas": [
        {"Id": 477, "Name": "All Summer Terrain", "Trails": [
        ], "Lifts": [
        ]},
        {"Id": 339, "Name": "Golden Peak", "Trails": [
          {"Id": 4957, "Name": "12 to 1 Connector", "Difficulty": 1, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false},
          {"Id": 4958, "Name": "Brisk Walk", "Difficulty": 1, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false},
          {"Id": 4959, "Name": "Brisk Walk - Lower", "Difficulty": 1, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false},
          {"Id": 4966, "Name": "Pony Express - Lower", "Difficulty": 2, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false},
          {"Id": 5885, "Name": "Fall Line - Race Trail", "Difficulty": 3, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false},
          {"Id": 4973, "Name": "Golden Peak Terrain Park", "Difficulty": 5, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false}
        ], "Lifts": [
          {"Id": 4975, "Name": "Highline Express #10", "Status": 0, "Type": "quad", "SortOrder": 0, "Mountain": "Golden Peak", "WaitTimeInMinutes": null, "Capacity": 4, "OpenTime": "08:30", "CloseTime": "15:00"},
          {"Id": 4976, "Name": "Riva Bahn Express #6", "Status": 0, "Type": "quad", "SortOrder": 1, "Mountain": "Golden Peak", "WaitTimeInMinutes": null, "Capacity": 4, "OpenTime": "08:30", "CloseTime": "15:30"}
        ]},
        {"Id": 341, "Name": "Mid-Vail", "Trails": [
          {"Id": 5055, "Name": "Gitalong Road - Middle", "Difficulty": 1, "IsOpen": true, "IsGroomed": true, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": true},
          {"Id": 5057, "Name": "Lionsway - Upper", "Difficulty": 1, "IsOpen": true, "IsGroomed": true, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": true},
          {"Id": 5084, "Name": "Ramshorn - Lower", "Difficulty": 2, "IsOpen": true, "IsGroomed": true, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": true},
          {"Id": 5094, "Name": "Avanti - Middle", "Difficulty": 3, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false},
          {"Id": 5112, "Name": "Prima - Upper", "Difficulty": 4, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false},
          {"Id": 6000, "Name": "Avanti Terrain Park", "Difficulty": 5, "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": 1, "IsTrailWork": false}
        ], "Lifts": [
          {"Id": 5113, "Name": "Mountaintop Express #4", "Status": 3, "Type": "six", "SortOrder": 0, "Mountain": "Mid-Vail", "WaitTimeInMinutes": 0, "Capacity": 6, "OpenTime": "09:00", "CloseTime": "15:30"},
          {"Id": 5114, "Name": "Wildwood Express #3", "Status": 0, "Type": "quad", "SortOrder": 1, "Mountain": "Mid-Vail", "WaitTimeInMinutes": null, "Capacity": 4, "OpenTime": "08:30", "CloseTime": "16:00"}
        ]}
      ],
      "Lifts": [
        {"Id": 4975, "Name": "Highline Express #10", "Status": 0, "Type": "quad", "SortOrder": 7, "Mountain": "Golden Peak", "WaitTimeInMinutes": null, "Capacity": 4, "OpenTime": "08:30", "CloseTime": "15:00"},
        {"Id": 4976, "Name": "Riva Bahn Express #6", "Status": 0, "Type": "quad", "SortOrder": 8, "Mountain": "Golden Peak", "WaitTimeInMinutes": null, "Capacity": 4, "OpenTime": "08:30", "CloseTime": "15:30"},
        {"Id": 5113, "Name": "Mountaintop Express #4", "Status": 3, "Type": "six", "SortOrder": 25, "Mountain": "Mid-Vail", "WaitTimeInMinutes": 0, "Capacity": 6, "OpenTime": "09:00", "CloseTime": "15:30"},
        {"Id": 5114, "Name": "Wildwood Express #3", "Status": 0, "Type": "quad", "SortOrder": 26, "Mountain": "Mid-Vail", "WaitTimeInMinutes": null, "Capacity": 4, "OpenTime": "08:30", "CloseTime": "16:00"}
      ],
      "ErrorDetails": null,
      "IsSuccessful": true
    }
    """##

    /// The same page's second copy of the feed (names, ISO time), trimmed to one area.
    static let vailNamed = ##"""
    {
      "Date": "2026-12-02T20:15:07.8024702-07:00",
      "ResortId": 15,
      "GroomingAreas": [
        {"Id": 341, "Name": "Mid-Vail", "Trails": [
          {"Id": 5055, "Name": "Gitalong Road - Middle", "Difficulty": "Green", "IsOpen": true, "IsGroomed": true, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": "Skiing", "IsTrailWork": true},
          {"Id": 5112, "Name": "Prima - Upper", "Difficulty": "DoubleBlack", "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": "Skiing", "IsTrailWork": false},
          {"Id": 6000, "Name": "Avanti Terrain Park", "Difficulty": "TerrainPark", "IsOpen": false, "IsGroomed": false, "TrailInfo": "", "TrailLength": "0 (ft)", "TrailType": "Skiing", "IsTrailWork": false}
        ], "Lifts": [
          {"Id": 5113, "Name": "Mountaintop Express #4", "Status": "Scheduled", "Type": "six", "SortOrder": 0, "Mountain": "Mid-Vail", "WaitTimeInMinutes": 0, "Capacity": 6, "OpenTime": "09:00", "CloseTime": "15:30"},
          {"Id": 5114, "Name": "Wildwood Express #3", "Status": "Closed", "Type": "quad", "SortOrder": 1, "Mountain": "Mid-Vail", "WaitTimeInMinutes": null, "Capacity": 4, "OpenTime": "08:30", "CloseTime": "16:00"}
        ]}
      ],
      "Lifts": [
        {"Id": 5113, "Name": "Mountaintop Express #4", "Status": "Scheduled", "Type": "six", "SortOrder": 25, "Mountain": "Mid-Vail", "WaitTimeInMinutes": 0, "Capacity": 6, "OpenTime": "09:00", "CloseTime": "15:30"},
        {"Id": 5114, "Name": "Wildwood Express #3", "Status": "Closed", "Type": "quad", "SortOrder": 26, "Mountain": "Mid-Vail", "WaitTimeInMinutes": null, "Capacity": 4, "OpenTime": "08:30", "CloseTime": "16:00"}
      ],
      "ErrorDetails": null,
      "IsSuccessful": true
    }
    """##
}
