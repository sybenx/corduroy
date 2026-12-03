import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// Contract 0.5.2: the track uploads as it goes over any network; only full-size photos and videos
/// wait for Wi-Fi unless the rider's toggle says cell is fine.
final class UploadRulesTests: XCTestCase {
    func testOnlyFullSizePhotosAndVideosWaitForWiFi() {
        for kind in UploadRules.Kind.allCases where kind != .original {
            XCTAssertTrue(UploadRules.mayUseCell(kind, cellToggle: false), "\(kind) goes over any network")
            XCTAssertTrue(UploadRules.mayUseCell(kind, cellToggle: true))
        }
        XCTAssertFalse(UploadRules.mayUseCell(.original, cellToggle: false))
        XCTAssertTrue(UploadRules.mayUseCell(.original, cellToggle: true))
    }

    func testTrackBatchesUseAnyNetwork() {
        let api = APIClient(base: URL(string: "https://ski.example.invalid")!, token: "tok")
        let r = api.batchRequest(id: "b1")
        XCTAssertTrue(r.allowsCellularAccess)
        XCTAssertTrue(r.allowsExpensiveNetworkAccess, "cell and hotspots too")
        XCTAssertEqual(r.value(forHTTPHeaderField: "X-Batch-Id"), "b1")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Content-Encoding"), "gzip")
        XCTAssertEqual(r.url?.path, "/api/points/batch")
    }

    func testFullSizePiecesFollowTheToggle() {
        let api = APIClient(base: URL(string: "https://ski.example.invalid")!, token: "tok")
        let preview = api.mediaChunkRequest(id: "m", variant: .preview, offset: 0,
                                            allowCell: UploadRules.mayUseCell(.preview, cellToggle: false))
        XCTAssertTrue(preview.allowsCellularAccess)
        let original = api.mediaChunkRequest(id: "m", variant: .original, offset: 0,
                                             allowCell: UploadRules.mayUseCell(.original, cellToggle: false))
        XCTAssertFalse(original.allowsCellularAccess)
        XCTAssertFalse(original.allowsExpensiveNetworkAccess)
    }

    /// Contract 0.8.5: a rough-fix START's waiting ping goes first and alone; the riding state event
    /// and pings wait for its answer, and a failed one is dropped, never sent after them.
    func testRoughStartWaitingPingGoesFirstAndAlone() {
        let riding = LivePing(t: 1, batt: 80, state: .riding, resortId: TestResort.resortID,
                              fix: Point(t: 1, lat: 30, lon: -140))
        let paused = LivePing(t: 2, batt: 80, state: .paused, resortId: TestResort.resortID)
        var g = PingGate()
        XCTAssertTrue(g.mayPing(riding), "with no waiting ping out, everything goes at once")
        XCTAssertTrue(g.mayUpload(batches: true))

        XCTAssertTrue(g.lead(), "the waiting ping goes")
        XCTAssertFalse(g.mayUpload(batches: false), "the riding state event waits for its answer")
        XCTAssertFalse(g.mayPing(riding), "and so does the riding ping")
        XCTAssertFalse(g.mayPing(paused))
        XCTAssertFalse(g.lead(), "a second waiting ping meanwhile is dropped, not sent late")
        XCTAssertFalse(g.mayUpload(batches: true))

        let next = g.answered()  // answered or failed: either way the waiting ping is done with
        XCTAssertTrue(next.upload, "the upload with the riding state event goes first")
        XCTAssertTrue(next.batches)
        XCTAssertEqual(next.pings, [riding, paused], "then the pings, in order")
        XCTAssertFalse(g.holding)
        XCTAssertTrue(g.mayPing(riding), "after the answer, pings go straight out again")
        XCTAssertTrue(g.mayUpload(batches: false))
        let none = g.answered()
        XCTAssertFalse(none.upload)
        XCTAssertTrue(none.pings.isEmpty)
    }
}
