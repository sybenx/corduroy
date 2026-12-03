import XCTest

/// Runs and lifts (0.7.0), driven like a rider would: Runs and lifts, under Open the map, opens
/// the resort's page, which is shared once it is up; wandering off to another page on the site shares
/// nothing; Refresh shares again; opening it again later shares again. Run by
/// Tools/sim_status_test.py, which starts the mock server (it serves a made-up status page) and
/// checks that exactly three reports came in, each saying what the page says.
final class RunsAndLiftsUITests: XCTestCase {
    private var server: String {
        ProcessInfo.processInfo.environment["CORDUROY_SERVER"] ?? "http://127.0.0.1:8797"
    }

    func testSharedOncePerVisitAndOnRefresh() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-CorduroyTestServer", server, "-CorduroyTestJoin", "TEST|Lift Checker|#1e88e5",
                               "-CorduroyTestSkipSetup", "YES", "-CorduroyTestQuiet", "YES"]
        app.launch()

        XCTAssertTrue(app.buttons["maps"].waitForExistence(timeout: 20), "the main screen")
        let open = app.buttons["runs-and-lifts"]
        XCTAssertTrue(open.waitForExistence(timeout: 20), "the small button once the resort has a status page")
        open.tap()

        let shared = app.descendants(matching: .any).matching(identifier: "status-shared").firstMatch
        XCTAssertTrue(app.webViews.staticTexts["Test Peak"].waitForExistence(timeout: 20), "the resort's own page")
        XCTAssertTrue(shared.waitForExistence(timeout: 15), "shared once it was up")
        XCTAssertTrue(waitUntilGone(shared, timeout: 10), "the note goes away by itself")

        // Another page on the site: nothing to share there.
        let link = app.webViews.links["Trail map"]
        XCTAssertTrue(link.waitForExistence(timeout: 5))
        link.tap()
        XCTAssertTrue(app.webViews.staticTexts["Back to status"].waitForExistence(timeout: 10))
        XCTAssertFalse(shared.waitForExistence(timeout: 4), "no share from another page")

        // Refresh goes back to the status page and shares again.
        app.buttons["refresh-status"].tap()
        XCTAssertTrue(app.webViews.staticTexts["Test Peak"].waitForExistence(timeout: 20))
        XCTAssertTrue(shared.waitForExistence(timeout: 15), "shared again after Refresh")
        XCTAssertTrue(waitUntilGone(shared, timeout: 10))

        app.buttons["done"].tap()
        XCTAssertTrue(open.waitForExistence(timeout: 10), "back on the main screen")

        // A new visit shares again.
        open.tap()
        XCTAssertTrue(shared.waitForExistence(timeout: 20), "shared on the next visit")
        app.buttons["done"].tap()
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        app.terminate()
    }

    private func waitUntilGone(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while element.exists && Date() < deadline { usleep(200_000) }
        return !element.exists
    }
}
