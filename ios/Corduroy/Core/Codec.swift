import Foundation

/// Newline-delimited JSON for `/api/points/batch`: one contract `Point` per line, fixed key order,
/// short numbers, invalid values left out.
enum NDJSON {
    static func line(_ fix: Fix) -> String {
        let p = fix.point
        var s = "{\"t\":\(p.t),\"lat\":\(num(p.lat, 7)),\"lon\":\(num(p.lon, 7))"
        if let v = p.alt { s += ",\"alt\":\(num(v, 1))" }
        if let v = p.p { s += ",\"p\":\(num(v, 2))" }
        if let v = p.spd { s += ",\"spd\":\(num(v, 2))" }
        if let v = p.acc { s += ",\"acc\":\(num(v, 1))" }
        return s + "}"
    }

    static func encode(_ fixes: [Fix]) -> Data {
        var out = String()
        out.reserveCapacity(fixes.count * 96)
        for f in fixes {
            out += line(f)
            out += "\n"
        }
        return Data(out.utf8)
    }

    /// Rounded decimal text. Always a valid JSON number.
    static func num(_ v: Double, _ places: Int) -> String {
        guard v.isFinite else { return "0" }
        let m = pow(10.0, Double(places))
        let r = (v * m).rounded() / m
        if r == r.rounded(), abs(r) < 1e15 { return String(Int64(r)) }
        return String(r)
    }
}

/// gzip (RFC 1952) around the system's raw DEFLATE, plus CRC-32.
enum Gzip {
    static func compress(_ data: Data) -> Data? {
        let deflated: Data
        if data.isEmpty {
            deflated = Data([0x03, 0x00])  // an empty final fixed-Huffman block
        } else {
            guard let d = try? (data as NSData).compressed(using: .zlib) as Data else { return nil }
            deflated = d
        }
        var out = Data([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff])
        out.append(deflated)
        appendLE(&out, CRC32.checksum(data))
        appendLE(&out, UInt32(truncatingIfNeeded: data.count))
        return out
    }

    /// For tests and for reading back a batch file. Handles the plain header this app writes.
    static func decompress(_ gz: Data) -> Data? {
        let b = [UInt8](gz)
        guard b.count >= 18, b[0] == 0x1f, b[1] == 0x8b, b[2] == 0x08 else { return nil }
        let flags = b[3]
        var i = 10
        if flags & 0x04 != 0 {  // FEXTRA
            guard i + 2 <= b.count else { return nil }
            i += 2 + Int(b[i]) + Int(b[i + 1]) << 8
        }
        if flags & 0x08 != 0 { while i < b.count && b[i] != 0 { i += 1 }; i += 1 }  // FNAME
        if flags & 0x10 != 0 { while i < b.count && b[i] != 0 { i += 1 }; i += 1 }  // FCOMMENT
        if flags & 0x02 != 0 { i += 2 }  // FHCRC
        guard i <= b.count - 8 else { return nil }
        let body = Data(b[i..<(b.count - 8)])
        let crc = UInt32(b[b.count - 8]) | UInt32(b[b.count - 7]) << 8 | UInt32(b[b.count - 6]) << 16 | UInt32(b[b.count - 5]) << 24
        let size = UInt32(b[b.count - 4]) | UInt32(b[b.count - 3]) << 8 | UInt32(b[b.count - 2]) << 16 | UInt32(b[b.count - 1]) << 24
        let raw: Data
        if size == 0 {
            raw = Data()
        } else {
            guard let d = try? (body as NSData).decompressed(using: .zlib) as Data else { return nil }
            raw = d
        }
        guard CRC32.checksum(raw) == crc, UInt32(truncatingIfNeeded: raw.count) == size else { return nil }
        return raw
    }

    private static func appendLE(_ d: inout Data, _ v: UInt32) {
        d.append(UInt8(v & 0xff))
        d.append(UInt8((v >> 8) & 0xff))
        d.append(UInt8((v >> 16) & 0xff))
        d.append(UInt8((v >> 24) & 0xff))
    }
}

enum CRC32 {
    private static let table: [UInt32] = (0..<256).map { i -> UInt32 in
        var c = UInt32(i)
        for _ in 0..<8 { c = (c & 1) != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1 }
        return c
    }

    static func checksum(_ data: Data) -> UInt32 {
        var c: UInt32 = 0xFFFF_FFFF
        data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) in
            for byte in buf { c = table[Int((c ^ UInt32(byte)) & 0xff)] ^ (c >> 8) }
        }
        return c ^ 0xFFFF_FFFF
    }
}

enum JSONFile {
    static func load<T: Decodable>(_ type: T.Type, from url: URL) -> T? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    static func save<T: Encodable>(_ value: T, to url: URL) throws {
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try enc.encode(value)
        try data.write(to: url, options: [.atomic])
    }
}

enum ServerAddress {
    static let defaultText = "https://ski.aaro.cc"

    /// "ski.aaro.cc" -> https://ski.aaro.cc. Nil when it cannot be a server address.
    static func normalize(_ text: String) -> URL? {
        var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, !s.contains(" ") else { return nil }
        if !s.lowercased().hasPrefix("http://") && !s.lowercased().hasPrefix("https://") { s = "https://" + s }
        while s.hasSuffix("/") { s.removeLast() }
        guard let url = URL(string: s), let host = url.host, !host.isEmpty else { return nil }
        return url
    }

    /// The group map in the browser, signed in as this rider: `<server>/#token=<token>`. The web map
    /// reads the token once and cleans the address bar; a fragment never goes to the server.
    static func mapLink(server: String, token: String?) -> URL? {
        guard let base = normalize(server) else { return nil }
        guard let token, !token.isEmpty else { return base }
        // Strict: the page reads it with URLSearchParams, which would turn a "+" into a space.
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        let encoded = token.addingPercentEncoding(withAllowedCharacters: allowed) ?? token
        return URL(string: base.absoluteString + "/#token=" + encoded)
    }
}
