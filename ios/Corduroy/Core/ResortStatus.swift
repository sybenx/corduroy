import Foundation

// Contract 0.7.0: which runs and lifts are open, read from the resort's own status page
// (`ResortSummary.status_url`) while a rider looks at it in the app, and shared with the group.

/// Contract `ResortStatusIn` lift status.
enum LiftStatus: String, Codable, Equatable, CaseIterable {
    case open, closed, hold, scheduled, unknown
}

/// Contract `ResortStatusIn` run difficulty.
enum RunDifficulty: String, Codable, Equatable, CaseIterable {
    case green, blue, black
    case doubleBlack = "double_black"
    case park, unknown
}

/// Contract `ResortStatusIn`: the lists read from a status page, as sent to
/// `POST /api/resorts/{id}/status`.
struct ResortStatusIn: Codable, Equatable {
    struct Lift: Codable, Equatable {
        var name: String
        var status: LiftStatus
        var area: String?
    }

    struct Run: Codable, Equatable {
        var name: String
        var open: Bool
        var groomed: Bool
        var difficulty: RunDifficulty
        var area: String?
    }

    /// The page's own as-of time, UTC ms.
    var sourceTime: Int64
    var sourceUrl: String?
    var lifts: [Lift]
    var runs: [Run]

    enum CodingKeys: String, CodingKey {
        case lifts, runs
        case sourceTime = "source_time"
        case sourceUrl = "source_url"
    }

    /// Contract limits: more than this and the server refuses the whole report.
    static let maxLifts = 500
    static let maxRuns = 2000
    static let maxText = 120
}

/// Reads `FR.TerrainStatusFeed`, the run and lift feed on Vail Resorts status pages, into
/// `ResortStatusIn`.
///
/// The page sets the feed twice. The first copy has numbers: lift `Status` 0 closed, 1 open, 2 on
/// hold, 3 scheduled, 4 unknown; trail `Difficulty` 0 unknown, 1 green, 2 blue, 3 black, 4 double
/// black, 5 terrain park, 7 extreme; `Date` as "/Date(ms)/". The second copy, the one the page is
/// left holding, has the same values as names ("Closed", "DoubleBlack", "TerrainPark", "Extreme")
/// and the time as ISO 8601 with an offset. Both read the same. Lifts come from the top-level
/// `Lifts` (area = the lift's `Mountain`), runs from `GroomingAreas[].Trails` (area = the grooming
/// area's `Name`). A missing or null `IsOpen` / `IsGroomed` is false. The contract has no
/// "extreme", so extreme terrain goes as double black.
enum TerrainStatusFeed {
    /// Evaluated in the page: the feed as JSON text, or "" when the page has none.
    static let script = """
    (function () {
      try {
        var f = window.FR && window.FR.TerrainStatusFeed;
        return f ? JSON.stringify(f) : "";
      } catch (e) {
        return "";
      }
    })();
    """

    /// A feed bigger than this is not a status feed.
    static let maxBytes = 5_000_000

    /// The script's answer to a report, or nil when there is nothing to share. `loadedAt` (UTC ms)
    /// stands in for the page's time when it has none that reads; `timeZone` (the resort's) is for a
    /// time written without an offset.
    static func read(json: String, sourceURL: String?, loadedAt: Int64, timeZone: TimeZone?) -> ResortStatusIn? {
        guard !json.isEmpty, json.utf8.count <= maxBytes, let data = json.data(using: .utf8),
              let feed = try? JSONSerialization.jsonObject(with: data) else { return nil }
        return normalize(feed, sourceURL: sourceURL, loadedAt: loadedAt, timeZone: timeZone)
    }

    static func normalize(_ feed: Any, sourceURL: String?, loadedAt: Int64, timeZone: TimeZone?) -> ResortStatusIn? {
        guard let f = feed as? [String: Any] else { return nil }
        if let ok = f["IsSuccessful"], !(ok is NSNull), !flag(ok) { return nil }
        let areas = objects(f["GroomingAreas"])

        var lifts: [ResortStatusIn.Lift] = []
        var seen = Set<String>()
        func addLift(_ l: [String: Any], areaName: String?) {
            guard let name = text(l["Name"]) else { return }
            let area = text(l["Mountain"]) ?? areaName
            let key = number(l["Id"]).map { "id \($0)" } ?? "name \(name.lowercased()) \(area?.lowercased() ?? "")"
            guard seen.insert(key).inserted else { return }
            lifts.append(.init(name: name, status: liftStatus(l["Status"]), area: area))
        }
        for l in objects(f["Lifts"]) { addLift(l, areaName: nil) }
        // The same lifts are listed under their areas too; any the top-level list missed count.
        for a in areas {
            for l in objects(a["Lifts"]) { addLift(l, areaName: text(a["Name"])) }
        }

        var runs: [ResortStatusIn.Run] = []
        for a in areas {
            let area = text(a["Name"])
            for t in objects(a["Trails"]) {
                guard let name = text(t["Name"]) else { continue }
                runs.append(.init(name: name, open: flag(t["IsOpen"]), groomed: flag(t["IsGroomed"]),
                                  difficulty: difficulty(t["Difficulty"]), area: area))
            }
        }

        guard !lifts.isEmpty || !runs.isEmpty else { return nil }
        var time = sourceTime(f["Date"], timeZone: timeZone) ?? loadedAt
        if time > loadedAt + 86_400_000 { time = loadedAt }  // a page from the future: trust the phone
        return ResortStatusIn(sourceTime: time, sourceUrl: sourceURL,
                              lifts: Array(lifts.prefix(ResortStatusIn.maxLifts)),
                              runs: Array(runs.prefix(ResortStatusIn.maxRuns)))
    }

    // MARK: - Values

    static func liftStatus(_ v: Any?) -> LiftStatus {
        if let n = number(v) {
            switch n {
            case 0: return .closed
            case 1: return .open
            case 2: return .hold
            case 3: return .scheduled
            default: return .unknown
            }
        }
        switch key(v) {
        case "open": return .open
        case "closed": return .closed
        case "onhold", "hold": return .hold
        case "scheduled": return .scheduled
        default: return .unknown
        }
    }

    static func difficulty(_ v: Any?) -> RunDifficulty {
        if let n = number(v) {
            switch n {
            case 1: return .green
            case 2: return .blue
            case 3: return .black
            case 4, 7: return .doubleBlack
            case 5: return .park
            default: return .unknown
            }
        }
        switch key(v) {
        case "green": return .green
        case "blue": return .blue
        case "black": return .black
        case "doubleblack", "extreme": return .doubleBlack
        case "terrainpark", "park": return .park
        default: return .unknown
        }
    }

    /// "/Date(1796267707802)/" (also with an offset after the ms, which changes nothing), ISO 8601
    /// ("2026-12-02T20:15:07.8024702-07:00"; without an offset it is the resort's local time), or
    /// a number of ms (or s) since 1970. Nil when it does not read.
    static func sourceTime(_ v: Any?, timeZone: TimeZone?) -> Int64? {
        if let n = v as? NSNumber, !isBool(n) {
            let d = n.doubleValue
            guard d.isFinite, d > 0, d < 1e14 else { return nil }
            return plausible(d >= 1e11 ? Int64(d) : Int64(d * 1000))
        }
        guard let raw = v as? String else { return nil }
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let open = s.range(of: "Date(") {
            // Digits, then maybe an offset ("-0700") that changes nothing: the ms are UTC.
            var rest = Substring(s[open.upperBound...])
            let negative = rest.first == "-"
            if negative { rest = rest.dropFirst() }
            let digits = String(rest.prefix { $0.isASCII && $0.isNumber })
            return Int64(digits).map { negative ? -$0 : $0 }.flatMap(plausible)
        }
        return iso(s, timeZone: timeZone).flatMap(plausible)
    }

    private static let isoPattern = try! NSRegularExpression(
        pattern: #"^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$"#)

    private static func iso(_ s: String, timeZone: TimeZone?) -> Int64? {
        let ns = s as NSString
        guard let m = isoPattern.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        func group(_ i: Int) -> String? {
            let r = m.range(at: i)
            return r.location == NSNotFound ? nil : ns.substring(with: r)
        }
        var c = DateComponents()
        c.year = group(1).flatMap { Int($0) }
        c.month = group(2).flatMap { Int($0) }
        c.day = group(3).flatMap { Int($0) }
        c.hour = group(4).flatMap { Int($0) }
        c.minute = group(5).flatMap { Int($0) }
        c.second = group(6).flatMap { Int($0) } ?? 0
        guard let mo = c.month, (1...12).contains(mo), let d = c.day, (1...31).contains(d),
              let h = c.hour, (0...23).contains(h), let mi = c.minute, (0...59).contains(mi),
              let sec = c.second, (0...60).contains(sec) else { return nil }
        var zone = timeZone ?? TimeZone(identifier: "UTC")!
        if let z = group(8) {
            if z == "Z" || z == "z" {
                zone = TimeZone(identifier: "UTC")!
            } else {
                let sign = z.hasPrefix("-") ? -1 : 1
                let digits = z.dropFirst().filter(\.isNumber)
                let hh = Int(digits.prefix(2)) ?? 0
                let mm = digits.count > 2 ? Int(digits.dropFirst(2)) ?? 0 : 0
                guard hh <= 18, mm < 60, let tz = TimeZone(secondsFromGMT: sign * (hh * 3600 + mm * 60)) else { return nil }
                zone = tz
            }
        }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        guard let date = cal.date(from: c) else { return nil }
        var ms = Int64((date.timeIntervalSince1970 * 1000).rounded())
        if let frac = group(7) {
            ms += Int64(String((frac + "000").prefix(3))) ?? 0
        }
        return ms
    }

    /// Between 2000 and 2100: anything else is a misread.
    private static func plausible(_ ms: Int64) -> Int64? {
        (946_684_800_000...4_102_444_800_000).contains(ms) ? ms : nil
    }

    // MARK: - JSON plumbing

    private static func objects(_ v: Any?) -> [[String: Any]] {
        (v as? [Any] ?? []).compactMap { $0 as? [String: Any] }
    }

    /// Trimmed, non-empty, at most the contract's length.
    private static func text(_ v: Any?) -> String? {
        guard let s = (v as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        return String(s.prefix(ResortStatusIn.maxText))
    }

    /// true / false, 1 / 0 or "true" / "false"; anything else (null, missing) is false.
    private static func flag(_ v: Any?) -> Bool {
        if let n = v as? NSNumber { return n.boolValue }
        if let s = v as? String { return ["true", "yes", "1"].contains(s.trimmingCharacters(in: .whitespaces).lowercased()) }
        return false
    }

    /// A whole number, from a JSON number (not true / false) or digits in a string.
    private static func number(_ v: Any?) -> Int? {
        if let n = v as? NSNumber {
            guard !isBool(n), n.doubleValue.isFinite, n.doubleValue == n.doubleValue.rounded() else { return nil }
            return n.intValue
        }
        if let s = v as? String { return Int(s.trimmingCharacters(in: .whitespaces)) }
        return nil
    }

    /// A name reduced to its letters, lowercased: "On-Hold" and "OnHold" are both "onhold".
    private static func key(_ v: Any?) -> String {
        guard let s = v as? String else { return "" }
        return String(s.lowercased().filter(\.isLetter))
    }

    private static func isBool(_ n: NSNumber) -> Bool {
        CFGetTypeID(n as CFTypeRef) == CFBooleanGetTypeID()
    }
}

/// Which resort's page "Runs and lifts" opens (0.7.0).
enum StatusPage {
    struct Target: Identifiable, Equatable {
        var resort: ResortSummary
        var url: URL
        var id: String { resort.id }
    }

    /// A resort's `status_url` as a page to open: https only (plain http just for this computer
    /// itself, which the simulator tests use).
    static func url(_ text: String?) -> URL? {
        guard let s = text?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty,
              let u = URL(string: s), let host = u.host?.lowercased(), !host.isEmpty else { return nil }
        switch u.scheme?.lowercased() {
        case "https": return u
        case "http": return ["127.0.0.1", "localhost", "::1"].contains(host) ? u : nil
        default: return nil
        }
    }

    /// While tracking, the session's resort (its page, or none). Otherwise the resort with a page
    /// nearest the last known position, then the one last ridden, then the first with a page.
    /// Hidden resorts only count as the session's own.
    static func pick(resorts: [TrackerResort], session: TrackerResort?, tracking: Bool, near fix: Fix?) -> Target? {
        func target(_ r: ResortSummary) -> Target? {
            // The config's copy is the fresher one: an organizer may have set the page since.
            let current = resorts.first(where: { $0.resort.id == r.id })?.resort ?? r
            return url(current.statusUrl).map { Target(resort: current, url: $0) }
        }
        if tracking, let s = session { return target(s.resort) }
        let withPage = resorts.filter { $0.resort.hidden != true }.compactMap { r in target(r.resort).map { (r, $0) } }
        if let fix {
            let nearest = withPage.min { a, b in distance(a.0, fix) < distance(b.0, fix) }
            if let nearest { return nearest.1 }
        }
        if let s = session, s.resort.hidden != true, let t = target(s.resort) { return t }
        return withPage.first?.1
    }

    private static func distance(_ r: TrackerResort, _ fix: Fix) -> Double {
        Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM)?.distanceOutside(fix) ?? .infinity
    }
}
