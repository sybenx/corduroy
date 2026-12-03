import XCTest

/// The "You" screen, driven like a rider would: a taken name gets a plain answer, a free one
/// sticks, a color, the photos switch, and removing the picture. Run by Tools/sim_you_test.py,
/// which starts the mock server (with another rider already in the group) and checks what it got.
final class AccountUITests: XCTestCase {
    private var server: String {
        ProcessInfo.processInfo.environment["CORDUROY_SERVER"] ?? "http://127.0.0.1:8796"
    }

    func testEditYourself() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-CorduroyTestServer", server, "-CorduroyTestJoin", "TEST|You Rider|#e53935",
                               "-CorduroyTestSkipSetup", "YES", "-CorduroyTestQuiet", "YES", "-CorduroyTestAvatar", "YES"]
        app.launch()

        XCTAssertTrue(app.buttons["start-stop"].waitForExistence(timeout: 20), "the main screen with START")
        XCTAssertTrue(app.buttons["maps"].exists)
        let you = app.buttons["you"]
        XCTAssertTrue(you.waitForExistence(timeout: 10))
        // The test picture goes up right after joining; give it a moment.
        sleep(3)
        you.tap()

        let name = app.textFields["name"]
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["remove-picture"].waitForExistence(timeout: 15), "the picture sent after joining")

        replace(name, with: "Taken Name")
        app.buttons["save-name"].tap()
        XCTAssertTrue(app.staticTexts["Someone in your group already has that name."].waitForExistence(timeout: 10))

        replace(name, with: "Renamed Rider")
        app.buttons["save-name"].tap()
        XCTAssertTrue(waitUntilGone(app.buttons["save-name"], timeout: 10), "saved: nothing left to save")
        XCTAssertFalse(app.staticTexts["Someone in your group already has that name."].exists)

        let taken = app.buttons["color-#8e24aa"]
        XCTAssertTrue(taken.waitForExistence(timeout: 5))
        XCTAssertFalse(taken.isEnabled, "another rider's color is greyed out")
        app.buttons["color-#43a047"].tap()
        sleep(2)

        let photos = app.switches["media-public"]
        XCTAssertTrue(photos.waitForExistence(timeout: 5))
        XCTAssertEqual(photos.value as? String, "1")
        let knob = photos.switches.firstMatch
        if knob.exists && knob.isHittable { knob.tap() } else { photos.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap() }
        if !waitForValue(photos, "0", timeout: 3) { print(photos.debugDescription) }
        XCTAssertTrue(waitForValue(photos, "0", timeout: 10), "photos for the group only")

        app.buttons["remove-picture"].tap()
        XCTAssertTrue(waitUntilGone(app.buttons["remove-picture"], timeout: 10), "picture removed")

        app.buttons["done"].tap()
        XCTAssertTrue(app.buttons["start-stop"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Renamed Rider"].waitForExistence(timeout: 5), "the main screen shows the new name")
        app.terminate()
    }

    /// STOP never stops on a single tap: it asks first, so a pocket tap can't end the day.
    func testStopAsksFirst() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-CorduroyTestStart", "YES", "-CorduroyTestQuiet", "YES"]
        app.launch()
        let button = app.buttons["start-stop"]
        XCTAssertTrue(button.waitForExistence(timeout: 20))
        XCTAssertTrue(waitForLabel(button, "Stop", timeout: 30), "tracking started")
        button.tap()
        let confirm = app.buttons.matching(identifier: "confirm-stop").firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "a tap only asks")
        // Tap outside: nothing stops.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1)).tap()
        XCTAssertTrue(waitUntilGone(confirm, timeout: 5))
        XCTAssertEqual(button.label, "Stop", "still tracking")
        button.tap()
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(waitForLabel(button, "Start", timeout: 10), "stopped after saying yes")
        app.terminate()
    }

    private func waitForLabel(_ e: XCUIElement, _ label: String, timeout: TimeInterval) -> Bool {
        let p = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", label), object: e)
        return XCTWaiter().wait(for: [p], timeout: timeout) == .completed
    }

    private func replace(_ field: XCUIElement, with text: String) {
        field.tap()
        let current = (field.value as? String) ?? ""
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count + 2))
        field.typeText(text)
    }

    private func waitUntilGone(_ e: XCUIElement, timeout: TimeInterval) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: e)
        return XCTWaiter().wait(for: [gone], timeout: timeout) == .completed
    }

    private func waitForValue(_ e: XCUIElement, _ value: String, timeout: TimeInterval) -> Bool {
        let p = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: e)
        return XCTWaiter().wait(for: [p], timeout: timeout) == .completed
    }
}
