import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

final class InstallInfoTests: XCTestCase {
    func testExpirationDateFromAProfile() throws {
        let expires = Date(timeIntervalSince1970: 1_797_000_000)
        let plist = try PropertyListSerialization.data(
            fromPropertyList: ["ExpirationDate": expires, "Name": "iOS Team Provisioning Profile: cc.aaro.corduroy"],
            format: .xml, options: 0)
        // A real profile wraps the plist in a binary signature; mimic that with junk on both sides.
        var blob = Data([0x30, 0x82, 0x4e, 0x3c, 0x06, 0x09, 0x2a, 0x86])
        blob.append(plist)
        blob.append(Data([0xa0, 0x82, 0x0e, 0x00, 0x30, 0x82]))
        XCTAssertEqual(InstallInfo.expirationDate(fromProfile: blob), expires)
        XCTAssertNil(InstallInfo.expirationDate(fromProfile: Data("not a profile".utf8)))
    }

    func testWarningWindow() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertFalse(InstallInfo.needsWarning(expires: nil, now: now))
        XCTAssertFalse(InstallInfo.needsWarning(expires: now.addingTimeInterval(72 * 3600), now: now))
        XCTAssertTrue(InstallInfo.needsWarning(expires: now.addingTimeInterval(47 * 3600), now: now))
    }

    func testReminderIsADayAheadAndNeverInThePast() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertNil(InstallInfo.reminderDate(expires: nil, now: now))
        let expires = now.addingTimeInterval(5 * 86400)
        XCTAssertEqual(InstallInfo.reminderDate(expires: expires, now: now), expires.addingTimeInterval(-86400))
        // Less than a day left: no reminder (the main screen already warns).
        XCTAssertNil(InstallInfo.reminderDate(expires: now.addingTimeInterval(20 * 3600), now: now))
    }
}

final class InstallWordsTests: XCTestCase {
    private let cal: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "America/Denver")!
        return c
    }()
    private let us = Locale(identifier: "en_US")

    private func date(_ s: String) -> Date { ISO8601DateFormatter().date(from: s)! }

    func testUntilText() {
        // 2026-12-05 22:12 UTC is Saturday 3:12 PM in Denver.
        let text = InstallInfo.untilText(date("2026-12-05T22:12:00Z"), calendar: cal, locale: us)
        XCTAssertTrue(text.hasPrefix("This install works until Sat, Dec 5"), text)
        XCTAssertTrue(text.contains("3:12"), text)
        XCTAssertFalse(text.contains("\u{2014}"), "no em dashes")
    }

    func testDayAndTimeIsRelativeToNow() {
        let expires = date("2026-12-05T22:12:00Z")  // Sat 3:12 PM Denver
        let sameDay = date("2026-12-05T15:00:00Z")  // Sat 8 AM
        let dayBefore = date("2026-12-04T22:12:00Z")  // Fri 3:12 PM, when the reminder goes off
        let twoBefore = date("2026-12-03T23:00:00Z")  // Thu 4 PM
        XCTAssertTrue(InstallInfo.dayAndTime(expires, from: sameDay, calendar: cal, locale: us).hasPrefix("today at 3:12"))
        XCTAssertTrue(InstallInfo.dayAndTime(expires, from: dayBefore, calendar: cal, locale: us).hasPrefix("tomorrow at 3:12"))
        XCTAssertTrue(InstallInfo.dayAndTime(expires, from: twoBefore, calendar: cal, locale: us).hasPrefix("Saturday at 3:12"))
        let warning = InstallInfo.warningText(expires, now: dayBefore, calendar: cal, locale: us)
        XCTAssertTrue(warning.hasPrefix("This install stops working tomorrow at 3:12"), warning)
    }
}
