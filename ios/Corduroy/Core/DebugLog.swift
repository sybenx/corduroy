import Foundation

/// A small rolling text log the rider can share. Kept under `maxBytes` by dropping the oldest half.
/// Safe from any thread: the line buffer is locked and file writes go through one serial queue.
final class DebugLog: @unchecked Sendable {
    let url: URL
    let maxBytes: Int
    private let queue = DispatchQueue(label: "cc.aaro.corduroy.log")
    private let lock = NSLock()
    private var recent: [String] = []
    private let recentLimit = 300
    private let formatter: DateFormatter
    var mirrorToConsole = true

    init(url: URL, maxBytes: Int = 400_000) {
        self.url = url
        self.maxBytes = maxBytes
        formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "MM-dd HH:mm:ss.SSS"
        if let text = try? String(contentsOf: url, encoding: .utf8) {
            recent = Array(text.split(separator: "\n", omittingEmptySubsequences: true).suffix(recentLimit).map(String.init))
        }
    }

    func add(_ category: String, _ message: String, date: Date = Date()) {
        let line = "\(formatter.string(from: date)) [\(category)] \(message)"
        lock.lock()
        recent.append(line)
        if recent.count > recentLimit { recent.removeFirst(recent.count - recentLimit) }
        lock.unlock()
        if mirrorToConsole { print(line) }
        queue.async { [url, maxBytes] in
            DebugLog.append(line + "\n", to: url, maxBytes: maxBytes)
        }
    }

    func recentLines(_ n: Int) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return Array(recent.suffix(n))
    }

    /// Waits for pending writes. For tests and before sharing.
    func flush() { queue.sync {} }

    func fullText() -> String {
        flush()
        return (try? String(contentsOf: url, encoding: .utf8)) ?? ""
    }

    private static func append(_ text: String, to url: URL, maxBytes: Int) {
        let fm = FileManager.default
        if !fm.fileExists(atPath: url.path) {
            fm.createFile(atPath: url.path, contents: nil)
        }
        guard let h = try? FileHandle(forWritingTo: url) else { return }
        var size: UInt64 = 0
        do {
            try h.seekToEnd()
            try h.write(contentsOf: Data(text.utf8))
            size = try h.offset()
        } catch {
            // Disk full or file gone: logging is best effort.
        }
        try? h.close()
        if size > UInt64(maxBytes), let data = try? Data(contentsOf: url) {
            let keepFrom = data.count - maxBytes / 2
            var cut = keepFrom
            while cut < data.count, data[cut] != 0x0A { cut += 1 }
            let tail = cut < data.count ? data.subdata(in: (cut + 1)..<data.count) : Data()
            try? tail.write(to: url, options: .atomic)
        }
    }
}
