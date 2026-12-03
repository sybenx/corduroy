import AVFoundation
import CoreLocation
import Foundation
import Photos
import UIKit
import UniformTypeIdentifiers

/// Photos and videos taken while tracking show up on the group map by themselves: a small preview
/// right away on any network, the full-size original on Wi-Fi (or on cell data with the toggle on).
///
/// Only items taken with this phone's camera between START and the stop, and not outside the
/// resort, count (contract 0.3.4). Uploads use the contract's chunked, resumable upload, so a
/// restart picks up where it stopped. Full-size files go one at a time and only when they may be
/// sent: a photo is copied out of the library (never filling the phone), a video is read where it lies.
@MainActor
final class MediaService: NSObject, ObservableObject {
    @Published private(set) var access: PHAuthorizationStatus
    @Published private(set) var waitingPreviews = 0
    @Published private(set) var waitingOriginals = 0
    @Published private(set) var onMap = 0

    private let store: TrackStore?
    private let model: AppModel
    private let network: NetworkMonitor
    private let log: DebugLog
    private let previewsDir: URL
    private let originalsDir: URL
    private let piecesDir: URL
    /// Hands a request and its body file to the shared background session (set by AppServices).
    var enqueueBackground: ((URLRequest, URL, String) -> Void)?
    private var handOffWhenDone = false
    private var tracking = false
    private var observing = false
    private var sweepPending = false
    private var pumping = false
    private var pumpAgain = false
    private var nextTry = Date.distantPast
    private var failures = 0
    private var chunkCap = Int.max
    /// Videos being sent, read in place from the photo library (kept so the file stays readable).
    private var videoAssets: [String: AVURLAsset] = [:]
    /// This phone's camera model(s), learned from photos that reached the library as they were taken.
    private var knownModels: Set<String>
    private var roomWaitLogged = false
    static let cameraModelsKey = "corduroy.cameraModels"

    /// Tracking windows are kept this long, so photos from the last few days still find their way.
    static let windowKeepMs: Int64 = 7 * 86_400_000
    /// Preview size: longest side in pixels.
    static let previewSide: CGFloat = 1280

    init(store: TrackStore?, model: AppModel, network: NetworkMonitor, paths: AppPaths, log: DebugLog) {
        self.store = store
        self.model = model
        self.network = network
        self.log = log
        previewsDir = paths.mediaPreviews
        originalsDir = paths.mediaOriginals
        piecesDir = paths.mediaPieces
        access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        knownModels = Set(UserDefaults.standard.stringArray(forKey: MediaService.cameraModelsKey) ?? [])
        super.init()
    }

    private var canRead: Bool { access == .authorized || access == .limited }

    // MARK: - Permission

    func refreshAccess() {
        let now = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if now != access {
            access = now
            log.add("permission", "photos \(MediaService.accessName(now))")
            updateObserver()
            if canRead { sweep(reason: "photos allowed") }
        }
    }

    /// Asks once (setup, or the Turn on button). Never asked on its own.
    func requestAccess() async {
        guard access == .notDetermined else { return }
        let st = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        access = st
        log.add("permission", "photos \(MediaService.accessName(st))")
        updateObserver()
        if canRead { sweep(reason: "photos allowed") }
    }

    static func accessName(_ s: PHAuthorizationStatus) -> String {
        switch s {
        case .notDetermined: return "not asked yet"
        case .restricted: return "restricted"
        case .denied: return "off"
        case .authorized: return "all photos"
        case .limited: return "only picked photos"
        @unknown default: return "unknown"
        }
    }

    // MARK: - Tracking windows

    func trackingStarted(at t: Int64) {
        tracking = true
        guard model.sharePhotos else {
            log.add("media", "sharing photos is off, so none go to the map")
            return
        }
        do {
            try store?.openMediaWindow(at: t)
        } catch {
            log.add("media", "could not note the start for photos: \(error)")
        }
        updateObserver()
        log.add("media", canRead ? "photos and videos taken from now on go to the map"
                                 : "photos not allowed (\(MediaService.accessName(access))), so none go to the map")
    }

    /// "Share photos you take while skiing" changed. Off: the window closes now, so nothing taken
    /// while off is ever picked up, even after it is turned back on. On: a new window from now.
    func sharePhotosChanged() {
        let now = nowMs()
        if model.sharePhotos {
            if tracking { try? store?.openMediaWindow(at: now) }
            log.add("media", "sharing photos on")
        } else {
            if tracking { sweep(reason: "sharing turned off") }  // the ones taken before still go
            try? store?.closeMediaWindow(at: now)
            log.add("media", "sharing photos off")
        }
        updateObserver()
    }

    func trackingStopped(at t: Int64) {
        sweep(reason: "tracking stopped")  // the last ones, before the window closes
        do {
            try store?.closeMediaWindow(at: t)
        } catch {
            log.add("media", "could not note the stop for photos: \(error)")
        }
        tracking = false
        updateObserver()
    }

    /// Every launch.
    func launched(tracking: Bool, sessionStart: Int64?) {
        let now = nowMs()
        self.tracking = tracking
        if tracking, let start = sessionStart {
            // No-op when one is open; none while sharing is off.
            if model.sharePhotos { try? store?.openMediaWindow(at: start) }
        } else if !tracking {
            try? store?.closeMediaWindow(at: now)  // left open by a crash
        }
        store?.pruneMediaWindows(before: now - MediaService.windowKeepMs)
        store?.pruneMediaJobs(before: now - 2 * MediaService.windowKeepMs)
        removeStrayFiles()
        updateObserver()
        refreshCounts()
        log.add("media", "photos \(MediaService.accessName(access))\(waitingPreviews + waitingOriginals > 0 ? ", \(waitingPreviews) previews and \(waitingOriginals) full size waiting" : "")")
        sweep(reason: "launch")
    }

    private func updateObserver() {
        let want = tracking && canRead && model.sharePhotos
        guard want != observing else { return }
        if want {
            PHPhotoLibrary.shared().register(self)
        } else {
            PHPhotoLibrary.shared().unregisterChangeObserver(self)
        }
        observing = want
    }

    fileprivate func libraryChanged() {
        // The camera saves in bursts: look once, a moment later.
        guard !sweepPending else { return }
        sweepPending = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.sweepPending = false
                self.sweep(reason: "new in the library")
            }
        }
    }

    // MARK: - Finding new photos

    /// Adds every photo and video taken inside a tracking window that is not queued yet.
    func sweep(reason: String) {
        guard let store, canRead else { return }
        let now = nowMs()
        let windows = store.mediaWindows(since: now - MediaService.windowKeepMs)
        guard let first = windows.first else { return }
        let opts = PHFetchOptions()
        opts.predicate = NSPredicate(format: "creationDate >= %@", Date(timeIntervalSince1970: Double(first.start) / 1000) as NSDate)
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: true)]
        opts.includeAssetSourceTypes = [.typeUserLibrary]
        let known = store.knownAssets()
        var added = 0
        PHAsset.fetchAssets(with: opts).enumerateObjects { asset, _, _ in
            guard asset.mediaType == .image || asset.mediaType == .video,
                  !known.contains(asset.localIdentifier),
                  !asset.mediaSubtypes.contains(.photoScreenshot),
                  !asset.mediaSubtypes.contains(.videoScreenRecording),
                  let created = asset.creationDate else { return }
            let t = Int64((created.timeIntervalSince1970 * 1000).rounded())
            guard MediaPlan.inWindows(t, windows, now: now) else { return }
            if (try? store.addMediaJob(MediaService.job(for: asset, takenAt: t, now: now))) == true { added += 1 }
        }
        if added > 0 {
            log.add("media", "\(added) new \(added == 1 ? "photo or video" : "photos and videos") to share (\(reason))")
        } else if reason == "new in the library" {
            log.add("media", "library changed; nothing new from tracking time")
        }
        refreshCounts()
        pump(reason: reason)
    }

    static func job(for a: PHAsset, takenAt t: Int64, now: Int64) -> MediaJob {
        var j = MediaJob(id: UUID().uuidString.lowercased(), asset: a.localIdentifier,
                         kind: a.mediaType == .video ? .video : .photo, takenAt: t, added: now)
        if let loc = a.location, CLLocationCoordinate2DIsValid(loc.coordinate),
           loc.coordinate.latitude != 0 || loc.coordinate.longitude != 0 {
            // Where the camera says it was taken. Without it, the server places it on the track.
            j.lat = (loc.coordinate.latitude * 1e7).rounded() / 1e7
            j.lon = (loc.coordinate.longitude * 1e7).rounded() / 1e7
        }
        if a.pixelWidth > 0 { j.width = a.pixelWidth }
        if a.pixelHeight > 0 { j.height = a.pixelHeight }
        if a.mediaType == .video, a.duration > 0 { j.durationMs = Int((a.duration * 1000).rounded()) }
        j.fileName = originalResource(a)?.originalFilename
        if #available(iOS 26, *), let added = a.addedDate {
            j.addedAt = Int64((added.timeIntervalSince1970 * 1000).rounded())
        }
        return j
    }

    /// The file as taken: the photo (not the Live Photo's video) or the video, without edits.
    static func originalResource(_ a: PHAsset) -> PHAssetResource? {
        let all = PHAssetResource.assetResources(for: a)
        let type: PHAssetResourceType = a.mediaType == .video ? .video : .photo
        return all.first { $0.type == type } ?? all.first
    }

    private func asset(_ id: String) -> PHAsset? {
        PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject
    }

    // MARK: - Uploading

    private enum StepResult {
        /// Something moved on: keep going.
        case progress
        /// This item can't go on right now; the others can.
        case skip
        /// Nothing can go on right now (offline, the server is down, signed out).
        case stop
    }

    func pump(reason: String, force: Bool = false) {
        guard let store, canRead, model.identity != nil, !model.needsRejoin else { return }
        if pumping {
            pumpAgain = pumpAgain || force
            return
        }
        if !force && Date() < nextTry { return }
        pumping = true
        let task = BackgroundTask.begin("media")
        Task {
            var skip: Set<String> = []
            var steps = 0
            loop: while steps < 1000, let api = model.api(), !model.needsRejoin {
                guard let (job, step) = MediaPlan.pick(store.mediaJobs(), online: network.isOnline,
                                                       bulk: network.allowsBulk(cell: model.cellUpload), skip: skip) else { break }
                steps += 1
                let r: StepResult
                switch step {
                case .makePreview: r = await makePreview(job)
                case .register: r = await register(job, declaringOriginal: false, api: api)
                case .sendPreview: r = await send(job, .preview, api: api)
                case .exportOriginal: r = await exportOriginal(job)
                case .declareOriginal: r = await register(job, declaringOriginal: true, api: api)
                case .sendOriginal: r = await send(job, .original, api: api)
                }
                switch r {
                case .progress: continue
                case .skip: skip.insert(job.id)
                case .stop: break loop
                }
            }
            pumping = false
            refreshCounts()
            if handOffWhenDone {
                handOffWhenDone = false
                if UIApplication.shared.applicationState == .background && !tracking { handOff() }
            }
            task.end()
            if pumpAgain {
                pumpAgain = false
                pump(reason: "again", force: true)
            }
        }
    }

    func cellSettingChanged() {
        pump(reason: "cell setting", force: true)
    }

    /// First the checks (contract 0.3.4: this phone's camera, inside the resort), then the small JPEG.
    private func makePreview(_ job: MediaJob) async -> StepResult {
        var j = job
        guard let a = asset(j.asset) else { return drop(j, "gone", "the photo was deleted before it went up") }
        if let lat = j.lat, let lon = j.lon, insideAnyResort(lat: lat, lon: lon) == false {
            return drop(j, "outside", "taken outside the resort")
        }
        let allowDownload = network.allowsBulk(cell: model.cellUpload)
        var capture = MediaOrigin.Capture(make: nil, model: nil, takenAt: j.takenAt, durationMs: j.durationMs, addedAt: j.addedAt)
        let data: Data?
        if j.kind == .photo {
            guard let original = await photoData(a, allowDownload: allowDownload) else {
                return notReady(j, "photo not readable yet (maybe still in iCloud)")
            }
            (capture.make, capture.model) = PreviewMaker.cameraDetails(imageData: original)
            if let refusal = refusal(capture) { return refusal(j) }
            data = PreviewMaker.jpeg(fromImageData: original, maxSide: Int(MediaService.previewSide))
        } else {
            guard let video = await videoAsset(a, allowDownload: allowDownload) else {
                return notReady(j, "video not readable yet (maybe still in iCloud)")
            }
            (capture.make, capture.model) = await MediaService.cameraDetails(video)
            if let refusal = refusal(capture) { return refusal(j) }
            data = await requestImage(a)?.jpegData(compressionQuality: 0.8)
        }
        if let learned = MediaOrigin.learnedModel(capture), !knownModels.contains(learned) {
            knownModels.insert(learned)
            UserDefaults.standard.set(Array(knownModels).sorted(), forKey: MediaService.cameraModelsKey)
            log.add("media", "this phone's camera: \(learned)")
        }
        guard let data else { return notReady(j, "preview could not be made") }
        let url = previewsDir.appendingPathComponent("\(j.id).jpg")
        do {
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            log.add("media", "could not save a preview: \(error.localizedDescription)")
            return .skip
        }
        j.preview = VariantSpec(bytes: Int64(data.count), mime: "image/jpeg", sha256: FileDigest.sha256(of: data))
        j.lastError = nil
        save(j)
        return .progress
    }

    /// Why an item is not the rider's to share, as a drop, or nil when it is.
    private func refusal(_ c: MediaOrigin.Capture) -> ((MediaJob) -> StepResult)? {
        let why: String
        switch MediaOrigin.judge(c, knownModels: knownModels) {
        case .ownCamera: return nil
        case .noCameraDetails: why = "not taken with this phone's camera (saved from another app)"
        case .otherCamera: why = "taken with another camera"
        case .addedLater: why = "reached this phone long after it was taken (synced or saved)"
        case .otherPhone: why = "taken with someone else's phone"
        }
        let code = MediaOrigin.judge(c, knownModels: knownModels).rawValue
        return { [weak self] j in self?.drop(j, code, why) ?? .skip }
    }

    private func notReady(_ job: MediaJob, _ why: String) -> StepResult {
        var j = job
        if j.lastError != why { log.add("media", "\(label(j)): \(why)") }
        j.lastError = why
        save(j)
        return .skip
    }

    /// Whether a position is inside some resort's boundary plus buffer (nil: no resorts to judge by).
    private func insideAnyResort(lat: Double, lon: Double) -> Bool? {
        let bounds = (model.config?.resorts ?? []).compactMap { Boundary(geoJSON: $0.boundary, bufferM: $0.resort.bufferM) }
        guard !bounds.isEmpty else { return nil }
        return bounds.contains { $0.contains(lat: lat, lon: lon) }
    }

    /// The photo file as taken (for its camera details and the preview). Downloads from iCloud only
    /// when allowed.
    private func photoData(_ a: PHAsset, allowDownload: Bool) async -> Data? {
        let opts = PHImageRequestOptions()
        opts.version = .original
        opts.deliveryMode = .highQualityFormat
        opts.isNetworkAccessAllowed = allowDownload
        let once = Once()
        return await withCheckedContinuation { (c: CheckedContinuation<Data?, Never>) in
            PHImageManager.default().requestImageDataAndOrientation(for: a, options: opts) { data, _, _, _ in
                if once.fire() { c.resume(returning: data) }
            }
        }
    }

    /// The video as taken, as a file the app may read in place.
    private func videoAsset(_ a: PHAsset, allowDownload: Bool) async -> AVURLAsset? {
        let opts = PHVideoRequestOptions()
        opts.version = .original
        opts.deliveryMode = .highQualityFormat
        opts.isNetworkAccessAllowed = allowDownload
        let once = Once()
        let box = AssetBox()
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            PHImageManager.default().requestAVAsset(forVideo: a, options: opts) { asset, _, _ in
                guard once.fire() else { return }
                box.asset = asset as? AVURLAsset
                c.resume()
            }
        }
        return box.asset
    }

    /// The video's own camera details (make and model in its metadata).
    static func cameraDetails(_ video: AVAsset) async -> (make: String?, model: String?) {
        let items = (try? await video.load(.metadata)) ?? []
        func value(_ ids: [AVMetadataIdentifier]) async -> String? {
            for id in ids {
                if let item = AVMetadataItem.metadataItems(from: items, filteredByIdentifier: id).first,
                   let v = try? await item.load(.stringValue), !v.isEmpty { return v }
            }
            return nil
        }
        return (await value([.quickTimeMetadataMake, .commonIdentifierMake]),
                await value([.quickTimeMetadataModel, .commonIdentifierModel]))
    }

    private func requestImage(_ a: PHAsset) async -> UIImage? {
        let opts = PHImageRequestOptions()
        opts.deliveryMode = .highQualityFormat
        opts.resizeMode = .exact
        opts.isNetworkAccessAllowed = true
        opts.version = .current
        let w = CGFloat(a.pixelWidth), h = CGFloat(a.pixelHeight)
        var target = CGSize(width: MediaService.previewSide, height: MediaService.previewSide)
        if w > 0, h > 0 {
            let scale = min(1, MediaService.previewSide / max(w, h))
            target = CGSize(width: (w * scale).rounded(), height: (h * scale).rounded())
        }
        let once = Once()
        return await withCheckedContinuation { (c: CheckedContinuation<UIImage?, Never>) in
            PHImageManager.default().requestImage(for: a, targetSize: target, contentMode: .aspectFit, options: opts) { image, info in
                if (info?[PHImageResultIsDegradedKey] as? Bool) == true { return }
                if once.fire() { c.resume(returning: image) }
            }
        }
    }

    private enum PrepareResult {
        case ready(VariantSpec)
        case gone
        case tooBig
        case noRoom
        case failed(String)
    }

    /// Gets an original ready to send: a photo is copied out of the library (only with room to
    /// spare, and the only copy on the phone); a video is measured where it lies.
    private func prepareOriginal(_ j: MediaJob) async -> PrepareResult {
        guard let a = asset(j.asset) else { return .gone }
        if j.kind == .video {
            guard let video = await videoAsset(a, allowDownload: true) else { return .failed("could not open the video") }
            let url = video.url
            let size = MediaService.fileSize(url)
            guard size > 0 else { return .failed("the video came out empty") }
            let sha: String
            do {
                sha = try await Task.detached(priority: .utility) { try FileDigest.sha256(of: url) }.value
            } catch {
                return .failed("could not read the video: \(error.localizedDescription)")
            }
            videoAssets[j.id] = video
            let type = MediaService.originalResource(a).flatMap { UTType($0.uniformTypeIdentifier) } ?? UTType(filenameExtension: url.pathExtension)
            return .ready(VariantSpec(bytes: size, mime: type?.preferredMIMEType ?? "video/quicktime", sha256: sha))
        }
        guard let res = MediaService.originalResource(a) else { return .gone }
        switch OriginalRoom.check(estimate: OriginalRoom.photoEstimate(pixels: a.pixelWidth * a.pixelHeight), free: freeSpace()) {
        case .tooBig: return .tooBig
        case .wait: return .noRoom
        case .ok: break
        }
        clearCopies(keeping: nil)  // one copy on the phone at a time
        let url = originalsDir.appendingPathComponent("\(j.id).original")
        let opts = PHAssetResourceRequestOptions()
        opts.isNetworkAccessAllowed = true
        do {
            try await PHAssetResourceManager.default().writeData(for: res, toFile: url, options: opts)
        } catch {
            try? FileManager.default.removeItem(at: url)
            return .failed("could not copy the full size: \(error.localizedDescription)")
        }
        let size = MediaService.fileSize(url)
        guard size > 0 else { return .failed("the full size came out empty") }
        guard size <= OriginalRoom.budgetBytes else {
            try? FileManager.default.removeItem(at: url)
            return .tooBig
        }
        let sha: String
        do {
            sha = try await Task.detached(priority: .utility) { try FileDigest.sha256(of: url) }.value
        } catch {
            return .failed("could not read the full size: \(error.localizedDescription)")
        }
        let mime = UTType(res.uniformTypeIdentifier)?.preferredMIMEType ?? "image/jpeg"
        return .ready(VariantSpec(bytes: size, mime: mime, sha256: sha))
    }

    private func exportOriginal(_ job: MediaJob) async -> StepResult {
        var j = job
        switch await prepareOriginal(j) {
        case .ready(let spec):
            j.original = spec
            j.originalFailingSince = nil
            j.lastError = nil
            roomWaitLogged = false
            save(j)
            return .progress
        case .gone:
            return keepPreviewOnly(j, "deleted before the full size went up")
        case .tooBig:
            return keepPreviewOnly(j, "too big to copy on the phone")
        case .noRoom:
            if !roomWaitLogged {
                roomWaitLogged = true
                log.add("media", "the phone is nearly full: full-size uploads wait until there is room")
            }
            return .skip
        case .failed(let why):
            let now = nowMs()
            if j.originalFailingSince == nil { j.originalFailingSince = now }
            if MediaPlan.givesUpOnOriginal(failingSince: j.originalFailingSince, now: now) {
                return keepPreviewOnly(j, "the full size could not be read for a day (\(why))")
            }
            if j.lastError != why { log.add("media", "\(label(j)): \(why)") }
            j.lastError = why
            save(j)
            return .skip
        }
    }

    /// Where an original's bytes are read from: the copy for a photo, the library file for a video.
    private func originalFile(_ j: MediaJob) -> URL? {
        if j.kind == .video { return videoAssets[j.id]?.url }
        let url = originalsDir.appendingPathComponent("\(j.id).original")
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    private static func fileSize(_ url: URL) -> Int64 {
        (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize).map { Int64($0) } ?? 0
    }

    /// Free space for important data on the phone, if iOS says.
    private func freeSpace() -> Int64? {
        try? originalsDir.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
    }

    /// Removes full-size copies, except the one for `keeping`.
    private func clearCopies(keeping id: String?) {
        for url in (try? FileManager.default.contentsOfDirectory(at: originalsDir, includingPropertiesForKeys: nil)) ?? [] {
            if let id, url.lastPathComponent == "\(id).original" { continue }
            try? FileManager.default.removeItem(at: url)
        }
    }

    /// The full size can't go up; the preview stays on the map.
    private func keepPreviewOnly(_ job: MediaJob, _ why: String) -> StepResult {
        var j = job
        j.originalDone = true
        j.lastError = why
        save(j)
        videoAssets[j.id] = nil
        try? FileManager.default.removeItem(at: originalsDir.appendingPathComponent("\(j.id).original"))
        if j.previewDone { try? FileManager.default.removeItem(at: previewsDir.appendingPathComponent("\(j.id).jpg")) }
        log.add("media", "\(label(j)): \(why); the preview stays on the map")
        return .progress
    }

    private func register(_ job: MediaJob, declaringOriginal: Bool, api: APIClient) async -> StepResult {
        var j = job
        guard let body = j.createBody(includeOriginal: declaringOriginal) else { return .skip }
        do {
            let up = try await api.createMedia(body)
            j.registered = true
            j.previewSent = up.preview.offset
            j.previewDone = up.preview.complete
            if let o = up.original {
                j.originalDeclared = true
                j.originalSent = o.offset
                j.originalDone = o.complete
            } else if declaringOriginal {
                j.lastError = "server did not take the full size"
                save(j)
                return .skip
            }
            failures = 0
            save(j)
            return .progress
        } catch let e as APIClient.Failure {
            if case .http(let status, let code, _) = e {
                switch status {
                case 401:
                    model.markUnauthorized()
                    return .stop
                case 409:
                    // The server knows this id with other bytes: start the item over under a new id.
                    restart(j, why: "the server had it differently (\(code ?? "409"))")
                    return .progress
                case 422:
                    let why = code == "outside_trip" ? "taken outside the trip" : "the server could not read it"
                    return drop(j, code ?? "invalid", why)
                default:
                    break
                }
            }
            return backoff("\(label(j)): \(e)")
        } catch {
            return backoff("\(label(j)): \(error)")
        }
    }

    private func send(_ job: MediaJob, _ v: MediaVariant, api: APIClient) async -> StepResult {
        var j = job
        guard let spec = v == .preview ? j.preview : j.original else { return .skip }
        guard let maxChunk = model.config?.tunables.maxChunkBytes, maxChunk > 0 else { return .stop }
        var file: URL
        if v == .preview {
            file = previewsDir.appendingPathComponent("\(j.id).jpg")
            guard FileManager.default.fileExists(atPath: file.path) else {
                restart(j, why: "its preview file was missing")
                return .progress
            }
        } else if let known = originalFile(j) {
            file = known
        } else {
            // After a relaunch (video) or when iOS cleared caches (photo copy): get it again. It must
            // match what was announced.
            switch await prepareOriginal(j) {
            case .ready(let fresh) where fresh == spec:
                guard let again = originalFile(j) else { return .skip }
                file = again
            case .ready:
                return keepPreviewOnly(j, "the full size changed since it was announced")
            case .gone:
                return keepPreviewOnly(j, "deleted before the full size went up")
            case .tooBig:
                return keepPreviewOnly(j, "too big to copy on the phone")
            case .noRoom:
                return .skip
            case .failed(let why):
                return notReady(j, why)
            }
        }
        var offset = v == .preview ? j.previewSent : j.originalSent
        var mismatches = 0
        while true {
            if v == .original && !network.allowsBulk(cell: model.cellUpload) { return .stop }
            if !network.isOnline { return .stop }
            if UIApplication.shared.applicationState == .background && !tracking {
                // About to be suspended: iOS's background uploader takes it from here.
                handOffWhenDone = true
                return .stop
            }
            let range = MediaPlan.chunk(offset: offset, total: spec.bytes, maxChunk: min(maxChunk, chunkCap))
            let data: Data
            do {
                // All sent but never heard "complete": an empty chunk asks the server where it stands.
                data = try range.map { try FileDigest.read(file, $0) } ?? Data()
            } catch {
                log.add("media", "\(label(j)): could not read the file: \(error.localizedDescription)")
                return .skip
            }
            let result: APIClient.ChunkResult
            do {
                result = try await api.uploadChunk(id: j.id, variant: v, offset: offset, data: data,
                                                   allowCell: UploadRules.mayUseCell(v == .preview ? .preview : .original,
                                                                                     cellToggle: model.cellUpload))
            } catch let e as APIClient.Failure {
                save(j)
                if e.status == 401 {
                    model.markUnauthorized()
                    return .stop
                }
                return backoff("\(label(j)) \(v.rawValue): \(e)")
            } catch {
                save(j)
                return backoff("\(label(j)) \(v.rawValue): \(error)")
            }
            switch result {
            case .stored(let o, let up):
                mismatches = 0
                offset = o
                setSent(&j, v, o)
                let complete = (v == .preview ? up?.preview.complete : up?.original?.complete) ?? false
                if complete || (o >= spec.bytes && up == nil) {
                    finish(&j, v)
                    save(j)
                    return .progress
                }
                save(j)
                failures = 0
            case .offsetMismatch(let o):
                mismatches += 1
                offset = o
                setSent(&j, v, o)
                save(j)
                if mismatches > 3 { return backoff("\(label(j)) \(v.rawValue): the server keeps moving its offset") }
            case .checksumMismatch:
                j.checksumRestarts += 1
                offset = 0
                setSent(&j, v, 0)
                log.add("media", "\(label(j)) \(v.rawValue): bytes did not match; sending again from the start")
                if j.checksumRestarts >= 3 {
                    if v == .preview { return drop(j, "checksum", "it kept arriving damaged") }
                    return keepPreviewOnly(j, "the full size kept arriving damaged")
                }
                save(j)
            case .notDeclared:
                // The server forgot it (an unfinished upload is cleared after a while): announce it again.
                if v == .preview { j.registered = false } else { j.originalDeclared = false }
                setSent(&j, v, 0)
                save(j)
                return .progress
            case .tooLarge:
                let size = range.map { Int($0.count) } ?? maxChunk
                guard size > 256 * 1024 else { return backoff("\(label(j)): the server refuses even small pieces") }
                chunkCap = size / 2
                log.add("media", "pieces too large for the server; trying \(chunkCap / 1024) KB")
            }
        }
    }

    // MARK: - Finishing with the app closed

    /// The app is going to sleep without tracking: hand each item's next piece to iOS, which sends
    /// it even with the app suspended or closed (full-size pieces wait for Wi-Fi unless cell data
    /// is allowed) and wakes the app to hand over the piece after it.
    func handOffToBackground() {
        if pumping {
            handOffWhenDone = true
            return
        }
        handOff()
    }

    private func handOff() {
        guard let store, canRead, model.api() != nil, !model.needsRejoin else { return }
        let handed = store.mediaJobs().filter { handOff($0) }.count
        if handed > 0 { log.add("media", "handed \(handed) \(handed == 1 ? "upload" : "uploads") to iOS to finish") }
        if store.mediaJobs().contains(where: { MediaPlan.next($0, online: true, bulk: true).map { !$0.isSend } ?? false }) {
            // Copying out or announcing needs the app; that waits for the next time it runs.
            log.add("media", "some photos wait for Hesh to open again")
        }
    }

    @discardableResult
    private func handOff(_ job: MediaJob) -> Bool {
        guard let api = model.api(), let enqueue = enqueueBackground,
              let maxChunk = model.config?.tunables.maxChunkBytes, maxChunk > 0 else { return false }
        var j = job
        let v: MediaVariant
        switch MediaPlan.next(j, online: true, bulk: true) {
        case .sendPreview: v = .preview
        case .sendOriginal: v = .original
        default: return false
        }
        guard let spec = v == .preview ? j.preview : j.original else { return false }
        let offset = v == .preview ? j.previewSent : j.originalSent
        let file = v == .preview ? previewsDir.appendingPathComponent("\(j.id).jpg") : originalFile(j)
        guard let file, let range = MediaPlan.chunk(offset: offset, total: spec.bytes, maxChunk: min(maxChunk, chunkCap)),
              let data = try? FileDigest.read(file, range) else { return false }
        let piece = piecesDir.appendingPathComponent("\(j.id).\(v.rawValue).\(offset)")
        do {
            try data.write(to: piece, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            return false
        }
        let request = api.mediaChunkRequest(id: j.id, variant: v, offset: offset,
                                            allowCell: UploadRules.mayUseCell(v == .preview ? .preview : .original,
                                                                              cellToggle: model.cellUpload))
        enqueue(request, piece, "media:\(j.id):\(v.rawValue):\(offset)")
        j.backgroundPiece = "\(v.rawValue):\(offset)"
        save(j)
        return true
    }

    /// iOS sent (or gave up on) a piece handed over earlier, maybe with the app relaunched for it.
    func backgroundPieceFinished(description: String, response: HTTPURLResponse?, body: Data?, error: String?) {
        let parts = description.split(separator: ":").map(String.init)
        guard parts.count == 4, let v = MediaVariant(rawValue: parts[2]) else { return }
        try? FileManager.default.removeItem(at: piecesDir.appendingPathComponent("\(parts[1]).\(parts[2]).\(parts[3])"))
        guard var j = store?.mediaJobs().first(where: { $0.id == parts[1] }) else { return }
        // Only the piece the item is waiting for counts; an older one was already sorted out at launch.
        guard j.backgroundPiece == "\(parts[2]):\(parts[3])" else { return }
        j.backgroundPiece = nil
        var more = false
        if let response, let result = try? APIClient.chunkResult(response, body ?? Data(), variant: v) {
            switch result {
            case .stored(let o, let up):
                setSent(&j, v, o)
                let total = (v == .preview ? j.preview : j.original)?.bytes ?? .max
                let complete = (v == .preview ? up?.preview.complete : up?.original?.complete) ?? (o >= total)
                if complete { finish(&j, v) }
                more = true
            case .offsetMismatch(let o):
                setSent(&j, v, o)
                more = true
            case .checksumMismatch:
                j.checksumRestarts += 1
                setSent(&j, v, 0)
                log.add("media", "\(label(j)) \(v.rawValue): bytes did not match; sending again from the start")
                more = j.checksumRestarts < 3
            case .notDeclared:
                if v == .preview { j.registered = false } else { j.originalDeclared = false }
                setSent(&j, v, 0)
            case .tooLarge:
                let size = Int(min(Int64(Int.max), (v == .preview ? j.preview : j.original)?.bytes ?? 0))
                chunkCap = max(256 * 1024, min(chunkCap, model.config?.tunables.maxChunkBytes ?? size) / 2)
                more = true
            }
        } else {
            if response?.statusCode == 401 { model.markUnauthorized() }
            log.add("media", "\(label(j)) \(v.rawValue): piece not sent (\(error ?? "HTTP \(response?.statusCode ?? 0)"))")
        }
        save(j)
        refreshCounts()
        if UIApplication.shared.applicationState == .background && !tracking {
            if more { handOff(j) }
        } else {
            pump(reason: "background piece done", force: true)
        }
    }

    /// After a launch: items whose piece iOS no longer holds go back to normal.
    func reconcileBackground(live: Set<String>) {
        guard let store else { return }
        for var j in store.mediaJobs() where j.background && !live.contains(j.id) {
            j.backgroundPiece = nil
            save(j)
        }
        for url in (try? FileManager.default.contentsOfDirectory(at: piecesDir, includingPropertiesForKeys: nil)) ?? [] {
            let id = url.lastPathComponent.split(separator: ".").first.map(String.init) ?? ""
            if !live.contains(id) { try? FileManager.default.removeItem(at: url) }
        }
        refreshCounts()
        pump(reason: "launch", force: true)
    }

    private func setSent(_ j: inout MediaJob, _ v: MediaVariant, _ o: Int64) {
        if v == .preview { j.previewSent = o } else { j.originalSent = o }
    }

    private func finish(_ j: inout MediaJob, _ v: MediaVariant) {
        if v == .preview {
            j.previewDone = true
            log.add("media", "\(label(j)) is on the map")
        } else {
            j.originalDone = true
            videoAssets[j.id] = nil
            try? FileManager.default.removeItem(at: originalsDir.appendingPathComponent("\(j.id).original"))
            log.add("media", "\(label(j)): full size uploaded")
        }
        if j.previewDone && j.originalDone {
            try? FileManager.default.removeItem(at: previewsDir.appendingPathComponent("\(j.id).jpg"))
        }
        j.lastError = nil
        failures = 0
    }

    private func drop(_ job: MediaJob, _ code: String, _ why: String) -> StepResult {
        var j = job
        j.dropped = code
        j.lastError = why
        save(j)
        removeFiles(j.id)
        log.add("media", "\(label(j)) not shared: \(why)")
        return .progress
    }

    /// Start an item over under a new id (the old one can't be finished as declared).
    private func restart(_ job: MediaJob, why: String) {
        var j = job
        removeFiles(j.id)
        try? store?.deleteMediaJob(j.id)
        let oldID = j.id
        j.id = UUID().uuidString.lowercased()
        j.preview = nil
        j.original = nil
        j.registered = false
        j.originalDeclared = false
        j.previewSent = 0
        j.originalSent = 0
        j.previewDone = false
        j.originalDone = false
        j.checksumRestarts = 0
        j.lastError = nil
        _ = try? store?.addMediaJob(j)
        log.add("media", "\(String(oldID.prefix(8))) starts over as \(String(j.id.prefix(8))): \(why)")
    }

    private func backoff(_ why: String) -> StepResult {
        failures += 1
        let wait = min(900, 30 * pow(2, Double(min(failures - 1, 5))))
        nextTry = Date().addingTimeInterval(wait)
        log.add("media", "\(why); next try in \(Int(wait)) s")
        return .stop
    }

    private func save(_ j: MediaJob) {
        do {
            try store?.updateMediaJob(j)
        } catch {
            log.add("media", "could not save upload progress: \(error)")
        }
    }

    func refreshCounts() {
        let jobs = store?.mediaJobs() ?? []
        waitingPreviews = jobs.filter { $0.dropped == nil && !$0.previewDone }.count
        waitingOriginals = jobs.filter { $0.dropped == nil && $0.previewDone && !$0.originalDone }.count
        onMap = jobs.filter { $0.previewDone }.count
    }

    private func label(_ j: MediaJob) -> String {
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        let when = f.string(from: Date(timeIntervalSince1970: Double(j.takenAt) / 1000))
        return "\(j.kind == .video ? "video" : "photo") from \(when) (\(String(j.id.prefix(8))))"
    }

    private func removeFiles(_ id: String) {
        try? FileManager.default.removeItem(at: previewsDir.appendingPathComponent("\(id).jpg"))
        try? FileManager.default.removeItem(at: originalsDir.appendingPathComponent("\(id).original"))
    }

    /// Files whose item is finished or forgotten.
    private func removeStrayFiles() {
        let all = store?.mediaJobs() ?? []
        let jobs = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        for url in (try? FileManager.default.contentsOfDirectory(at: previewsDir, includingPropertiesForKeys: nil)) ?? [] {
            let id = url.deletingPathExtension().lastPathComponent
            guard let j = jobs[id], j.dropped == nil, !(j.previewDone && j.originalDone) else {
                try? FileManager.default.removeItem(at: url)
                continue
            }
        }
        // At most one full-size copy: the one under way.
        clearCopies(keeping: all.first(where: { MediaPlan.originalUnderWay($0) && $0.kind == .photo })?.id)
    }
}

/// Carries a result that is not Sendable out of a PhotoKit callback.
final class AssetBox: @unchecked Sendable {
    var asset: AVURLAsset?
}

extension MediaService: PHPhotoLibraryChangeObserver {
    nonisolated func photoLibraryDidChange(_ changeInstance: PHChange) {
        onMain { [weak self] in self?.libraryChanged() }
    }
}

/// Lets a callback that may fire more than once resume a continuation only once.
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var fired = false

    func fire() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if fired { return false }
        fired = true
        return true
    }
}
