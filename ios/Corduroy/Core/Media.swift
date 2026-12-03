import CryptoKit
import Foundation

// Photos and videos taken while tracking, per schema/openapi.yaml (media tag): register with
// `POST /api/media`, then send each variant in chunks with `PATCH /api/media/{id}/{variant}`,
// preview first, original later (it may be declared by a second POST once the file is at hand).

enum MediaKind: String, Codable, Equatable {
    case photo, video
}

struct VariantSpec: Codable, Equatable {
    var bytes: Int64
    var mime: String
    var sha256: String
}

struct VariantStatus: Codable, Equatable {
    var offset: Int64
    var bytes: Int64
    var complete: Bool
}

/// The part of the server's `Media` the phone reads back.
struct MediaInfo: Codable, Equatable {
    var id: String
    var positionSource: String?
    var previewUrl: String?
    var originalUrl: String?

    enum CodingKeys: String, CodingKey {
        case id
        case positionSource = "position_source"
        case previewUrl = "preview_url"
        case originalUrl = "original_url"
    }
}

struct MediaUpload: Codable, Equatable {
    var media: MediaInfo
    var preview: VariantStatus
    var original: VariantStatus?
}

struct MediaCreate: Codable, Equatable {
    var id: String
    var kind: MediaKind
    var takenAt: Int64
    var lat: Double?
    var lon: Double?
    var durationMs: Int?
    var width: Int?
    var height: Int?
    var fileName: String?
    var preview: VariantSpec
    var original: VariantSpec?

    enum CodingKeys: String, CodingKey {
        case id, kind, lat, lon, width, height, preview, original
        case takenAt = "taken_at"
        case durationMs = "duration_ms"
        case fileName = "file_name"
    }
}

enum MediaVariant: String, Codable {
    case preview, original
}

/// One photo or video taken while tracking, on its way up. Kept in the track database until both
/// variants are on the server (or the server refused it for good).
struct MediaJob: Codable, Equatable {
    /// Our id for the item (client-generated UUID, lowercased), so every retry is the same item.
    var id: String
    /// The photo library's identifier for the asset.
    var asset: String
    var kind: MediaKind
    var takenAt: Int64
    var lat: Double?
    var lon: Double?
    var durationMs: Int?
    var width: Int?
    var height: Int?
    var fileName: String?
    /// Set once the preview file is written. Never changes after that: the server holds us to it.
    var preview: VariantSpec?
    /// Set once the original is copied out of the photo library.
    var original: VariantSpec?
    var registered = false
    var originalDeclared = false
    var previewSent: Int64 = 0
    var originalSent: Int64 = 0
    var previewDone = false
    var originalDone = false
    /// Final: the server refused the item (`outside_trip`, `invalid`) or the photo is gone.
    var dropped: String?
    /// Times the server reset a variant because the bytes did not match their checksum.
    var checksumRestarts = 0
    /// The piece with iOS's background uploader ("original:8388608"); the app waits for its answer.
    var backgroundPiece: String?
    /// When the item entered this phone's photo library (iOS 26 and later).
    var addedAt: Int64?
    /// Since when getting the full size keeps failing; after a day the preview stays alone.
    var originalFailingSince: Int64?
    var added: Int64
    var lastError: String?

    init(id: String, asset: String, kind: MediaKind, takenAt: Int64, added: Int64) {
        self.id = id
        self.asset = asset
        self.kind = kind
        self.takenAt = takenAt
        self.added = added
    }

    enum CodingKeys: String, CodingKey {
        case id, asset, kind, takenAt, lat, lon, durationMs, width, height, fileName, preview, original
        case registered, originalDeclared, previewSent, originalSent, previewDone, originalDone, dropped
        case checksumRestarts, backgroundPiece, addedAt, originalFailingSince, added, lastError
    }

    /// Tolerant: a job saved by an older build still loads (a job that fails to load would never go up,
    /// since its photo stays known).
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        asset = try c.decode(String.self, forKey: .asset)
        kind = try c.decode(MediaKind.self, forKey: .kind)
        takenAt = try c.decode(Int64.self, forKey: .takenAt)
        added = try c.decodeIfPresent(Int64.self, forKey: .added) ?? takenAt
        lat = try c.decodeIfPresent(Double.self, forKey: .lat)
        lon = try c.decodeIfPresent(Double.self, forKey: .lon)
        durationMs = try c.decodeIfPresent(Int.self, forKey: .durationMs)
        width = try c.decodeIfPresent(Int.self, forKey: .width)
        height = try c.decodeIfPresent(Int.self, forKey: .height)
        fileName = try c.decodeIfPresent(String.self, forKey: .fileName)
        preview = try c.decodeIfPresent(VariantSpec.self, forKey: .preview)
        original = try c.decodeIfPresent(VariantSpec.self, forKey: .original)
        registered = try c.decodeIfPresent(Bool.self, forKey: .registered) ?? false
        originalDeclared = try c.decodeIfPresent(Bool.self, forKey: .originalDeclared) ?? false
        previewSent = try c.decodeIfPresent(Int64.self, forKey: .previewSent) ?? 0
        originalSent = try c.decodeIfPresent(Int64.self, forKey: .originalSent) ?? 0
        previewDone = try c.decodeIfPresent(Bool.self, forKey: .previewDone) ?? false
        originalDone = try c.decodeIfPresent(Bool.self, forKey: .originalDone) ?? false
        dropped = try c.decodeIfPresent(String.self, forKey: .dropped)
        checksumRestarts = try c.decodeIfPresent(Int.self, forKey: .checksumRestarts) ?? 0
        backgroundPiece = try c.decodeIfPresent(String.self, forKey: .backgroundPiece)
        addedAt = try c.decodeIfPresent(Int64.self, forKey: .addedAt)
        originalFailingSince = try c.decodeIfPresent(Int64.self, forKey: .originalFailingSince)
        lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
    }

    var finished: Bool { dropped != nil || (previewDone && originalDone) }
    var background: Bool { backgroundPiece != nil }

    func createBody(includeOriginal: Bool) -> MediaCreate? {
        guard let preview else { return nil }
        return MediaCreate(id: id, kind: kind, takenAt: takenAt, lat: lat, lon: lon, durationMs: durationMs,
                           width: width, height: height, fileName: fileName, preview: preview,
                           original: includeOriginal ? original : nil)
    }
}

enum MediaStep: Equatable {
    /// Make the small JPEG (a poster frame for a video). Local work.
    case makePreview
    /// `POST /api/media` with the preview declared.
    case register
    case sendPreview
    /// Get the original ready: a photo is copied out of the photo library, a video is measured
    /// where it lies. Only when it may be sent (contract 0.3.4).
    case exportOriginal
    /// `POST /api/media` again with the same id, now declaring the original.
    case declareOriginal
    case sendOriginal

    var isPreviewStep: Bool { self == .makePreview || self == .register || self == .sendPreview }
    /// Steps that only move bytes, which iOS can do with the app closed.
    var isSend: Bool { self == .sendPreview || self == .sendOriginal }
}

/// What to do next (contract 0.3.4). Previews go on any network. Originals only when they may be
/// sent (Wi-Fi, or cell data with the toggle on), one item at a time from start to finish: get it
/// ready, announce it, send it, delete the copy. Every preview before any original.
enum MediaPlan {
    static func next(_ j: MediaJob, online: Bool, bulk: Bool) -> MediaStep? {
        if j.dropped != nil || j.background { return nil }
        if !j.previewDone {
            if j.preview == nil { return .makePreview }
            guard online else { return nil }
            return j.registered ? .sendPreview : .register
        }
        if j.originalDone { return nil }
        guard online, bulk else { return nil }
        if j.original == nil { return .exportOriginal }
        if !j.originalDeclared { return .declareOriginal }
        return .sendOriginal
    }

    /// An original under way: ready (copied or measured) but not all on the server yet.
    static func originalUnderWay(_ j: MediaJob) -> Bool {
        j.dropped == nil && j.previewDone && !j.originalDone && j.original != nil
    }

    /// The job to work on now: the oldest one with preview work; else the original under way (only
    /// one at a time: none other starts while it waits); else the oldest original to start.
    static func pick(_ jobs: [MediaJob], online: Bool, bulk: Bool, skip: Set<String> = []) -> (job: MediaJob, step: MediaStep)? {
        let sorted = jobs.sorted { ($0.takenAt, $0.id) < ($1.takenAt, $1.id) }
        for j in sorted where !skip.contains(j.id) {
            if let s = next(j, online: online, bulk: bulk), s.isPreviewStep { return (j, s) }
        }
        if let current = sorted.first(where: originalUnderWay) {
            guard !skip.contains(current.id), let s = next(current, online: online, bulk: bulk) else { return nil }
            return (current, s)
        }
        for j in sorted where !skip.contains(j.id) {
            if let s = next(j, online: online, bulk: bulk) { return (j, s) }
        }
        return nil
    }

    /// Getting the full size failed for this long: stop trying, the preview stays alone.
    static let giveUpOriginalAfterMs: Int64 = 86_400_000

    static func givesUpOnOriginal(failingSince: Int64?, now: Int64) -> Bool {
        guard let failingSince else { return false }
        return now - failingSince >= giveUpOriginalAfterMs
    }

    /// The bytes to send next: from `offset`, at most `maxChunk`, never past `total`.
    static func chunk(offset: Int64, total: Int64, maxChunk: Int) -> Range<Int64>? {
        guard offset >= 0, offset < total, maxChunk > 0 else { return nil }
        return offset..<min(total, offset + Int64(maxChunk))
    }

    /// Whether a photo taken at `t` falls inside a tracking window (`end` nil: still tracking).
    static func inWindows(_ t: Int64, _ windows: [(start: Int64, end: Int64?)], now: Int64) -> Bool {
        windows.contains { t >= $0.start && t <= ($0.end ?? now) }
    }
}

/// Room for a full-size copy (contract 0.3.4: never filling the phone). Photos are copied out of
/// the library one at a time; videos are read where they lie, so they need no room.
enum OriginalRoom {
    /// Always leave at least this much free.
    static let reserveBytes: Int64 = 1 << 30
    /// Never hold a copy bigger than this.
    static let budgetBytes: Int64 = 1 << 30

    /// A generous guess at a photo's file before copying it (HEIC is well under a byte a pixel,
    /// RAW about 1.5).
    static func photoEstimate(pixels: Int) -> Int64 { max(20 << 20, Int64(max(0, pixels)) * 2) }

    enum Verdict: Equatable {
        case ok
        /// Not enough free space right now: try again later.
        case wait
        /// Bigger than any copy the phone should hold: the preview stays alone.
        case tooBig
    }

    static func check(estimate: Int64, free: Int64?) -> Verdict {
        if estimate > budgetBytes { return .tooBig }
        guard let free else { return .ok }
        return free - estimate >= reserveBytes ? .ok : .wait
    }
}

/// Which photos and videos are the rider's to share (contract 0.3.4): taken with this phone's
/// camera, not saved from other apps or synced from other people. (Items from before START, after
/// the stop or from outside the resort are left out elsewhere.)
enum MediaOrigin {
    struct Capture: Equatable {
        /// Camera details from the file (EXIF/TIFF Make and Model, or the video's make and model).
        var make: String?
        var model: String?
        var takenAt: Int64
        var durationMs: Int?
        /// When it entered this phone's photo library (iOS 26 and later), else nil.
        var addedAt: Int64?
    }

    enum Verdict: String, Equatable {
        case ownCamera
        /// No camera details: saved from a chat or the web, or a screen grab.
        case noCameraDetails
        /// Not an iPhone camera: a file imported from another camera.
        case otherCamera
        /// It reached the library long after it was taken: synced or saved later.
        case addedLater
        /// Another iPhone model than this phone's camera: shared by someone else.
        case otherPhone
    }

    /// Reached the library this long after it ended: not this phone's camera, which saves at once.
    static let addedLateMs: Int64 = 10 * 60_000
    /// Reached the library within this of being taken: this phone's own camera, so its model is learned.
    static let capturedNowMs: Int64 = 10_000

    static func judge(_ c: Capture, knownModels: Set<String>) -> Verdict {
        guard let make = c.make?.trimmingCharacters(in: .whitespacesAndNewlines), !make.isEmpty,
              let model = c.model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty else {
            return .noCameraDetails
        }
        guard make.lowercased().hasPrefix("apple") else { return .otherCamera }
        if let added = c.addedAt, added - (c.takenAt + Int64(c.durationMs ?? 0)) > addedLateMs { return .addedLater }
        if !knownModels.isEmpty, !knownModels.contains(model) { return .otherPhone }
        return .ownCamera
    }

    /// This phone's camera model, learned from an item that reached the library as it was taken.
    static func learnedModel(_ c: Capture) -> String? {
        guard judge(c, knownModels: []) == .ownCamera, let added = c.addedAt,
              added - (c.takenAt + Int64(c.durationMs ?? 0)) <= capturedNowMs else { return nil }
        return c.model?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Which uploads may use cell data (contract 0.5.2). The track, events, live pings and photo
/// previews go as they are made, over any network. Only full-size photos and videos wait for
/// Wi-Fi, unless the rider's one toggle ("Upload photos and videos over cell") is on.
enum UploadRules {
    enum Kind: CaseIterable {
        case track, events, ping, preview, original
    }

    static func mayUseCell(_ kind: Kind, cellToggle: Bool) -> Bool {
        kind == .original ? cellToggle : true
    }
}

enum FileDigest {
    /// SHA-256 of a file as lowercase hex, read in 1 MiB pieces so a long video never sits in memory.
    static func sha256(of url: URL) throws -> String {
        let h = try FileHandle(forReadingFrom: url)
        defer { try? h.close() }
        var hasher = SHA256()
        while true {
            let piece = try h.read(upToCount: 1 << 20) ?? Data()
            if piece.isEmpty { break }
            hasher.update(data: piece)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func sha256(of data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// Reads `range` of a file.
    static func read(_ url: URL, _ range: Range<Int64>) throws -> Data {
        let h = try FileHandle(forReadingFrom: url)
        defer { try? h.close() }
        try h.seek(toOffset: UInt64(range.lowerBound))
        return try h.read(upToCount: Int(range.count)) ?? Data()
    }
}
