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
}
