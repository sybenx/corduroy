import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

final class AccountTests: XCTestCase {
    private func rider(_ id: String, _ name: String, _ color: String, avatar: String? = nil, pub: Bool = true) -> Rider {
        Rider(id: id, name: name, color: color, avatarUrl: avatar, mediaPublic: pub)
    }

    func testPaletteGreysOutOtherRidersColorsButNotMine() {
        let riders = [rider("me", "Me", "#e6194b"), rider("a", "Ann", "#3cb44b")]
        let p = Account.palette(server: ["#e6194b", "#3cb44b", "#4363d8"], saved: nil, riders: riders, me: "me")
        XCTAssertEqual(p.map(\.color), ["#e6194b", "#3cb44b", "#4363d8"])
        XCTAssertNil(p[0].takenBy, "my own color is mine to keep")
        XCTAssertEqual(p[1].takenBy, "a")
        XCTAssertNil(p[2].takenBy)
    }

    func testTheServersPaletteWins() {
        // 0.6.1: the group's palette as the server has it now, in its order, over what was kept at join.
        let riders = [rider("me", "Me", "#e6194b")]
        let p = Account.palette(server: ["#4363d8", "#e6194b"], saved: ["#e6194b", "#3cb44b"], riders: riders, me: "me")
        XCTAssertEqual(p.map(\.color), ["#4363d8", "#e6194b"])
        let kept = Account.palette(server: nil, saved: ["#e6194b", "#3cb44b"], riders: riders, me: "me")
        XCTAssertEqual(kept.map(\.color), ["#e6194b", "#3cb44b"], "an older server: the palette kept at join")
    }

    func testPaletteFallsBackOnlyForAnOlderServer() {
        // An older server and a phone that joined before the app kept the group's palette.
        let riders = [rider("me", "Me", "#e6194b"), rider("b", "Bo", "#123456")]
        let p = Account.palette(server: nil, saved: nil, riders: riders, me: "me")
        XCTAssertEqual(Array(p.prefix(12)).map(\.color), Account.defaultPalette)
        XCTAssertEqual(p.last?.color, "#123456", "a color someone uses is always shown")
        XCTAssertEqual(p.last?.takenBy, "b")
        XCTAssertEqual(Account.palette(server: [], saved: nil, riders: riders, me: "me").count, 13, "an empty list is no palette")
    }

    func testPlainWords() {
        let taken = APIClient.Failure.http(status: 409, code: "name_taken", retryAfter: nil)
        XCTAssertEqual(Account.message(taken, for: .name), "Someone in your group already has that name.")
        let color = APIClient.Failure.http(status: 409, code: "color_taken", retryAfter: nil)
        XCTAssertEqual(Account.message(color, for: .color), "Someone in your group already has that color.")
        let notOurs = APIClient.Failure.http(status: 422, code: "invalid", retryAfter: nil)
        XCTAssertEqual(Account.message(notOurs, for: .color), "That color isn't one of your group's colors.")
        XCTAssertEqual(Account.message(notOurs, for: .picture), "That picture can't be used. Pick another one.")
        let big = APIClient.Failure.http(status: 413, code: "too_large", retryAfter: nil)
        XCTAssertEqual(Account.message(big, for: .picture), "That picture is too big. Pick a smaller one.")
        XCTAssertEqual(Account.message(APIClient.Failure.network("offline"), for: .photos),
                       "Can't reach the server. Try again when you have signal.")
        for m in [Account.message(taken, for: .name), Account.message(big, for: .picture)] {
            XCTAssertFalse(m.contains("\u{2014}"), "no em dashes")
            XCTAssertFalse(m.lowercased().contains("http"), "no tech words")
        }
    }

    func testNames() {
        XCTAssertEqual(Account.cleanName("  Ann  "), "Ann")
        XCTAssertNil(Account.cleanName("   "))
        XCTAssertNil(Account.cleanName(String(repeating: "x", count: 33)))
        XCTAssertEqual(Account.cleanName(String(repeating: "x", count: 32))?.count, 32)
    }

    func testRequests() throws {
        let api = APIClient(base: URL(string: "https://ski.example.invalid")!, token: "tok")
        let put = api.avatarRequest(jpeg: Data([0xff, 0xd8, 0xff]))
        XCTAssertEqual(put.httpMethod, "PUT")
        XCTAssertEqual(put.url?.path, "/api/me/avatar")
        XCTAssertEqual(put.value(forHTTPHeaderField: "Content-Type"), "image/jpeg")
        XCTAssertEqual(put.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
        XCTAssertEqual(put.httpBody?.count, 3)
        let body = try APIClient.encoder().encode(RiderUpdate(mediaPublic: false))
        XCTAssertEqual(String(decoding: body, as: UTF8.self), #"{"media_public":false}"#, "only what changes")
        XCTAssertEqual(api.resolve("/api/avatars/r1.webp?v=2")?.absoluteString,
                       "https://ski.example.invalid/api/avatars/r1.webp?v=2")
        XCTAssertEqual(api.resolve("https://cdn.example.invalid/a.jpg")?.absoluteString, "https://cdn.example.invalid/a.jpg")
        XCTAssertNil(api.resolve(nil))
        let sub = APIClient(base: URL(string: "https://example.invalid/corduroy")!, token: nil)
        XCTAssertEqual(sub.resolve("api/avatars/r1.webp")?.absoluteString, "https://example.invalid/corduroy/api/avatars/r1.webp")
    }

    func testMeDecodes() throws {
        let json = """
        {"rider":{"id":"r1","name":"Ann","color":"#e6194b","avatar_url":null,"media_public":true},
         "device_id":"d1","platform":"ios",
         "group":{"id":"g1","name":"Family","riders":[{"id":"r1","name":"Ann","color":"#e6194b","avatar_url":null,"media_public":true}]}}
        """
        let me = try JSONDecoder().decode(Me.self, from: Data(json.utf8))
        XCTAssertEqual(me.rider.name, "Ann")
        XCTAssertEqual(me.group.riders.count, 1)
        XCTAssertTrue(me.rider.mediaPublic)
        XCTAssertNil(me.group.palette, "an older server sends no palette")
        let current = ##"{"id":"g1","name":"Family","palette":["#e6194b","#3cb44b"],"riders":[]}"##
        let g = try JSONDecoder().decode(GroupInfo.self, from: Data(current.utf8))
        XCTAssertEqual(g.palette, ["#e6194b", "#3cb44b"])
    }
}
