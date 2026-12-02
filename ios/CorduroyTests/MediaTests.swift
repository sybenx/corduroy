import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

final class MediaPlanTests: XCTestCase {
    private let spec = VariantSpec(bytes: 1000, mime: "image/jpeg", sha256: String(repeating: "a", count: 64))

    private func job(_ id: String, t: Int64) -> MediaJob {
        MediaJob(id: id, asset: "asset-\(id)", kind: .photo, takenAt: t, added: t)
    }

    func testStepsInOrder() {
        var j = job("a", t: 1)
        XCTAssertEqual(MediaPlan.next(j, online: false, bulk: false), .makePreview, "the preview is made even offline")
        j.preview = spec
        XCTAssertNil(MediaPlan.next(j, online: false, bulk: false))
        XCTAssertEqual(MediaPlan.next(j, online: true, bulk: false), .register)
        j.registered = true
        XCTAssertEqual(MediaPlan.next(j, online: true, bulk: false), .sendPreview)
        j.previewDone = true
        XCTAssertNil(MediaPlan.next(j, online: true, bulk: false), "no full-size copy on cell (0.3.4)")
        XCTAssertNil(MediaPlan.next(j, online: false, bulk: false))
        XCTAssertEqual(MediaPlan.next(j, online: true, bulk: true), .exportOriginal)
        j.original = VariantSpec(bytes: 5_000_000, mime: "image/heic", sha256: String(repeating: "b", count: 64))
        XCTAssertEqual(MediaPlan.next(j, online: true, bulk: true), .declareOriginal)
        j.originalDeclared = true
        XCTAssertNil(MediaPlan.next(j, online: true, bulk: false), "the bytes wait for Wi-Fi (or the cell toggle)")
        XCTAssertEqual(MediaPlan.next(j, online: true, bulk: true), .sendOriginal)
        j.backgroundPiece = "original:0"
        XCTAssertNil(MediaPlan.next(j, online: true, bulk: true), "a piece is with iOS: wait for its answer")
        j.backgroundPiece = nil
        j.originalDone = true
        XCTAssertNil(MediaPlan.next(j, online: true, bulk: true))
        XCTAssertTrue(j.finished)
    }

    func testDroppedJobsAreLeftAlone() {
        var j = job("a", t: 1)
        j.dropped = "outside_trip"
        XCTAssertNil(MediaPlan.next(j, online: true, bulk: true))
        XCTAssertTrue(j.finished)
    }

    func testEveryPreviewGoesBeforeAnyOriginal() {
        var old = job("old", t: 1)
        old.preview = spec
        old.registered = true
        old.previewDone = true  // waiting for its original
        var new = job("new", t: 2)
        new.preview = spec
        let pick = MediaPlan.pick([old, new], online: true, bulk: true)
        XCTAssertEqual(pick?.job.id, "new")
        XCTAssertEqual(pick?.step, .register)
        // Once the new one's preview is up, the old original goes.
        new.registered = true
        new.previewDone = true
        let next = MediaPlan.pick([old, new], online: true, bulk: true)
        XCTAssertEqual(next?.job.id, "old")
        XCTAssertEqual(next?.step, .exportOriginal)
        XCTAssertEqual(MediaPlan.pick([old, new], online: true, bulk: true, skip: ["old"])?.job.id, "new")
        XCTAssertNil(MediaPlan.pick([old, new], online: true, bulk: false), "nothing full size on cell")
    }

    func testOneOriginalAtATimeFromStartToFinish() {
        var a = job("a", t: 1)
        var b = job("b", t: 2)
        var c = job("c", t: 3)
        for i in [0, 1, 2] {
            var j = [a, b, c][i]
            j.preview = spec
            j.registered = true
            j.previewDone = true
            if i == 0 { a = j } else if i == 1 { b = j } else { c = j }
        }
        // b is under way (copied and announced); a is older but must wait.
        b.original = spec
        b.originalDeclared = true
        XCTAssertEqual(MediaPlan.pick([a, b, c], online: true, bulk: true)?.job.id, "b")
        XCTAssertEqual(MediaPlan.pick([a, b, c], online: true, bulk: true)?.step, .sendOriginal)
        b.backgroundPiece = "original:0"
        XCTAssertNil(MediaPlan.pick([a, b, c], online: true, bulk: true), "no second copy while one piece is with iOS")
        XCTAssertNil(MediaPlan.pick([a, b, c], online: true, bulk: true, skip: ["b"]), "nor when it failed this round")
        b.backgroundPiece = nil
        b.originalDone = true
        let next = MediaPlan.pick([a, b, c], online: true, bulk: true)
        XCTAssertEqual(next?.job.id, "a")
        XCTAssertEqual(next?.step, .exportOriginal)
        XCTAssertTrue(MediaPlan.originalUnderWay({ var x = a; x.original = spec; return x }()))
        XCTAssertFalse(MediaPlan.originalUnderWay(b), "done")
    }

    func testGivesUpOnAnOriginalAfterADay() {
        XCTAssertFalse(MediaPlan.givesUpOnOriginal(failingSince: nil, now: 10))
        XCTAssertFalse(MediaPlan.givesUpOnOriginal(failingSince: 0, now: 86_399_000))
        XCTAssertTrue(MediaPlan.givesUpOnOriginal(failingSince: 0, now: 86_400_000))
    }

    func testRoomForACopy() {
        let mb: Int64 = 1 << 20
        XCTAssertEqual(OriginalRoom.photoEstimate(pixels: 12_000_000), 24_000_000)
        XCTAssertEqual(OriginalRoom.photoEstimate(pixels: 100), 20 * mb, "never guess tiny")
        XCTAssertEqual(OriginalRoom.check(estimate: 24 * mb, free: 30_000 * mb), .ok)
        XCTAssertEqual(OriginalRoom.check(estimate: 24 * mb, free: 1_030 * mb), .wait, "would leave under 1 GB free")
        XCTAssertEqual(OriginalRoom.check(estimate: 2_000 * mb, free: 100_000 * mb), .tooBig, "over the 1 GB copy budget")
        XCTAssertEqual(OriginalRoom.check(estimate: 24 * mb, free: nil), .ok)
    }

    func testChunksNeverPassTheEndOrTheLimit() {
        XCTAssertEqual(MediaPlan.chunk(offset: 0, total: 20, maxChunk: 8), 0..<8)
        XCTAssertEqual(MediaPlan.chunk(offset: 16, total: 20, maxChunk: 8), 16..<20)
        XCTAssertNil(MediaPlan.chunk(offset: 20, total: 20, maxChunk: 8))
        XCTAssertNil(MediaPlan.chunk(offset: 0, total: 20, maxChunk: 0))
        // 8 MiB chunks for a 20 MiB video: three requests.
        var offset: Int64 = 0
        var count = 0
        while let r = MediaPlan.chunk(offset: offset, total: 20 << 20, maxChunk: 8 << 20) {
            offset = r.upperBound
            count += 1
        }
        XCTAssertEqual(count, 3)
    }

    func testTrackingWindows() {
        let w: [(start: Int64, end: Int64?)] = [(100, 200), (500, nil)]
        XCTAssertTrue(MediaPlan.inWindows(150, w, now: 1000))
        XCTAssertFalse(MediaPlan.inWindows(300, w, now: 1000), "between STOP and the next START")
        XCTAssertTrue(MediaPlan.inWindows(900, w, now: 1000))
        XCTAssertFalse(MediaPlan.inWindows(1200, w, now: 1000))
        XCTAssertFalse(MediaPlan.inWindows(50, w, now: 1000), "before START")
    }

    func testCreateBodyOmitsWhatIsUnknown() throws {
        var j = job("6f1c2d6e-0000-4000-8000-000000000001", t: 1_700_000_000_000)
        XCTAssertNil(j.createBody(includeOriginal: false), "no body before the preview exists")
        j.preview = spec
        j.width = 4032
        j.height = 3024
        j.fileName = "IMG_0042.HEIC"
        let data = try APIClient.encoder().encode(j.createBody(includeOriginal: true))
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["taken_at"] as? Int64, 1_700_000_000_000)
        XCTAssertEqual(obj["file_name"] as? String, "IMG_0042.HEIC")
        XCTAssertEqual(obj["kind"] as? String, "photo")
        XCTAssertNil(obj["lat"], "no position: the server places it from the track")
        XCTAssertNil(obj["original"], "the original is declared later")
        XCTAssertNil(obj["duration_ms"])
        XCTAssertNotNil(obj["preview"])
    }
}

final class MediaJobCodingTests: XCTestCase {
    func testAJobFromAnOlderBuildStillLoads() throws {
        // Only the fields the first version always wrote.
        let old = #"{"id":"m1","asset":"A/L0/001","kind":"photo","takenAt":5,"added":6,"previewDone":true}"#
        let j = try JSONDecoder().decode(MediaJob.self, from: Data(old.utf8))
        XCTAssertEqual(j.id, "m1")
        XCTAssertTrue(j.previewDone)
        XCTAssertFalse(j.originalDone)
        XCTAssertFalse(j.background)
        XCTAssertEqual(j.originalSent, 0)
        var full = j
        full.backgroundPiece = "original:262144"
        full.addedAt = 7
        full.originalFailingSince = 8
        full.original = VariantSpec(bytes: 9, mime: "video/quicktime", sha256: String(repeating: "c", count: 64))
        XCTAssertEqual(try JSONDecoder().decode(MediaJob.self, from: JSONEncoder().encode(full)), full)
    }
}

final class MediaWireTests: XCTestCase {
    private func response(_ status: Int, offset: Int64?) -> HTTPURLResponse {
        var h: [String: String] = [:]
        if let offset { h["Upload-Offset"] = String(offset) }
        return HTTPURLResponse(url: URL(string: "https://example.invalid/api/media/x/preview")!, statusCode: status,
                               httpVersion: "HTTP/1.1", headerFields: h)!
    }

    func testChunkAnswers() throws {
        XCTAssertEqual(try APIClient.chunkResult(response(200, offset: 8), Data("{}".utf8), variant: .preview),
                       .stored(offset: 8, upload: nil))
        XCTAssertEqual(try APIClient.chunkResult(response(409, offset: 4), Data(#"{"error":"offset_mismatch"}"#.utf8), variant: .preview),
                       .offsetMismatch(4))
        XCTAssertEqual(try APIClient.chunkResult(response(422, offset: 0), Data(#"{"error":"checksum_mismatch"}"#.utf8), variant: .original),
                       .checksumMismatch)
        XCTAssertEqual(try APIClient.chunkResult(response(404, offset: nil), Data(#"{"error":"not_found"}"#.utf8), variant: .original),
                       .notDeclared)
        XCTAssertEqual(try APIClient.chunkResult(response(413, offset: nil), Data(), variant: .original), .tooLarge)
        XCTAssertThrowsError(try APIClient.chunkResult(response(500, offset: nil), Data(), variant: .preview)) { e in
            XCTAssertEqual((e as? APIClient.Failure)?.status, 500)
        }
    }

    func testStoredOffsetFromTheBodyWhenTheHeaderIsMissing() throws {
        let body = #"{"media":{"id":"x","preview_url":null,"original_url":null},"preview":{"offset":12,"bytes":12,"complete":true}}"#
        let r = try APIClient.chunkResult(response(200, offset: nil), Data(body.utf8), variant: .preview)
        guard case .stored(let offset, let upload) = r else { return XCTFail("\(r)") }
        XCTAssertEqual(offset, 12)
        XCTAssertEqual(upload?.preview.complete, true)
    }

    func testChunkRequest() {
        let api = APIClient(base: URL(string: "https://ski.example.invalid")!, token: "tok")
        let r = api.mediaChunkRequest(id: "abc", variant: .original, offset: 8_388_608, allowCell: false)
        XCTAssertEqual(r.httpMethod, "PATCH")
        XCTAssertEqual(r.url?.path, "/api/media/abc/original")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Upload-Offset"), "8388608")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
        XCTAssertFalse(r.allowsCellularAccess)
    }

    func testDigest() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("digest-\(UUID().uuidString)")
        let data = Data((0..<3_000_000).map { UInt8($0 % 251) })
        try data.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        XCTAssertEqual(try FileDigest.sha256(of: url), FileDigest.sha256(of: data))
        XCTAssertEqual(FileDigest.sha256(of: Data("abc".utf8)),
                       "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        XCTAssertEqual(try FileDigest.read(url, 1_000_000..<1_000_010), data.subdata(in: 1_000_000..<1_000_010))
    }
}

final class MediaStoreTests: XCTestCase {
    private func makeStore() throws -> TrackStore {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent("media-\(UUID().uuidString).sqlite").path
        return try TrackStore(path: path)
    }

    func testJobsAreKeptOncePerPhotoAndUpdated() throws {
        let store = try makeStore()
        var j = MediaJob(id: "m1", asset: "A/L0/001", kind: .video, takenAt: 10, added: 20)
        XCTAssertTrue(try store.addMediaJob(j))
        XCTAssertFalse(try store.addMediaJob(MediaJob(id: "m2", asset: "A/L0/001", kind: .video, takenAt: 10, added: 21)),
                       "the same photo is never queued twice")
        j.previewDone = true
        j.durationMs = 4200
        try store.updateMediaJob(j)
        XCTAssertEqual(store.mediaJobs(), [j])
        XCTAssertEqual(store.knownAssets(), ["A/L0/001"])
        store.pruneMediaJobs(before: 100)
        XCTAssertEqual(store.mediaJobs().count, 1, "unfinished jobs are kept")
        j.originalDone = true
        try store.updateMediaJob(j)
        store.pruneMediaJobs(before: 100)
        XCTAssertEqual(store.mediaJobs(), [])
    }

    func testWindowsOpenOnceAndClose() throws {
        let store = try makeStore()
        try store.openMediaWindow(at: 100)
        try store.openMediaWindow(at: 150)  // already open: ignored
        XCTAssertEqual(store.mediaWindows(since: 0).map(\.start), [100])
        XCTAssertNil(store.mediaWindows(since: 0).first?.end)
        try store.closeMediaWindow(at: 200)
        try store.openMediaWindow(at: 500)
        let w = store.mediaWindows(since: 0)
        XCTAssertEqual(w.map(\.start), [100, 500])
        XCTAssertEqual(w.map(\.end), [200, nil])
        XCTAssertEqual(store.mediaWindows(since: 300).map(\.start), [500])
        store.pruneMediaWindows(before: 300)
        XCTAssertEqual(store.mediaWindows(since: 0).map(\.start), [500])
    }
}

final class MediaOriginTests: XCTestCase {
    private func capture(make: String? = "Apple", model: String? = "iPhone 17", taken: Int64 = 1_000_000,
                         duration: Int? = nil, added: Int64? = nil) -> MediaOrigin.Capture {
        MediaOrigin.Capture(make: make, model: model, takenAt: taken, durationMs: duration, addedAt: added)
    }

    func testThisPhonesCamera() {
        XCTAssertEqual(MediaOrigin.judge(capture(), knownModels: []), .ownCamera)
        XCTAssertEqual(MediaOrigin.judge(capture(added: 1_002_000), knownModels: ["iPhone 17"]), .ownCamera)
    }

    func testSavedFromChatsOrTheWebHasNoCameraDetails() {
        XCTAssertEqual(MediaOrigin.judge(capture(make: nil, model: nil), knownModels: []), .noCameraDetails)
        XCTAssertEqual(MediaOrigin.judge(capture(model: "  "), knownModels: []), .noCameraDetails)
        XCTAssertEqual(MediaOrigin.judge(capture(make: "Canon", model: "EOS R6"), knownModels: []), .otherCamera)
    }

    func testSyncedOrSavedLater() {
        // A shared-library item from someone else arrives long after it was taken.
        XCTAssertEqual(MediaOrigin.judge(capture(added: 1_000_000 + 11 * 60_000), knownModels: []), .addedLater)
        // A 15-minute video reaches the library when recording stops: that is not late.
        XCTAssertEqual(MediaOrigin.judge(capture(duration: 15 * 60_000, added: 1_000_000 + 15 * 60_000 + 3_000), knownModels: []),
                       .ownCamera)
    }

    func testAnotherPhonesCameraOnceThisOneIsKnown() {
        XCTAssertEqual(MediaOrigin.judge(capture(model: "iPhone 15"), knownModels: ["iPhone 17"]), .otherPhone)
        XCTAssertEqual(MediaOrigin.judge(capture(model: "iPhone 15"), knownModels: []), .ownCamera,
                       "nothing learned yet: camera details are enough")
    }

    func testLearnsThisPhonesModelOnlyFromFreshCaptures() {
        XCTAssertEqual(MediaOrigin.learnedModel(capture(added: 1_001_500)), "iPhone 17")
        XCTAssertNil(MediaOrigin.learnedModel(capture(added: 1_000_000 + 60_000)), "a minute later could be a sync")
        XCTAssertNil(MediaOrigin.learnedModel(capture(added: nil)), "older systems don't say when it arrived")
        XCTAssertNil(MediaOrigin.learnedModel(capture(make: nil, added: 1_000_500)))
    }
}
