import XCTest

/// Answers the Photos question the way a rider does ("Allow Full Access").
///
/// Used by Tools/sim_media_test.py before it plays photos and videos through the simulator:
/// recent simulators ignore `simctl privacy grant photos`, so the real question is answered here.
final class PhotosAccessUITests: XCTestCase {
    func testAllowFullPhotoAccess() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-CorduroyTestAskPhotos", "YES"]
        app.launch()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        var tapped: [String] = []
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            // "Allow Full Access", then on some systems a second "Allow Full Access" or "Allow".
            let full = springboard.buttons["Allow Full Access"]
            if full.waitForExistence(timeout: 3) {
                full.tap()
                tapped.append("Allow Full Access")
                continue
            }
            let allow = springboard.buttons["Allow"]
            if allow.exists {
                allow.tap()
                tapped.append("Allow")
                continue
            }
            if !tapped.isEmpty { break }
        }
        XCTAssertFalse(tapped.isEmpty, "the Photos question never showed")
        print("tapped: \(tapped)")
        app.terminate()
    }
}
