// swift-tools-version:5.9
// Builds Corduroy's platform-free core (Corduroy/Core) and its tests on a Mac:
//     cd ios && swift test
// The iPhone app compiles the same files; see Corduroy.xcodeproj.
import PackageDescription

let package = Package(
    name: "CorduroyCore",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [.library(name: "CorduroyCore", targets: ["CorduroyCore"])],
    targets: [
        .target(name: "CorduroyCore", path: "Corduroy/Core"),
        .testTarget(name: "CorduroyCoreTests", dependencies: ["CorduroyCore"], path: "CorduroyTests"),
    ]
)
