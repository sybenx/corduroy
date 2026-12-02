import CoreMotion
import Foundation

/// The accelerometer at 50 Hz while Riding, run through `JumpDetector` off the main thread.
/// Samples stay on the phone; only finished jumps come out, on the main thread.
final class JumpWatcher: @unchecked Sendable {
    private let motion = CMMotionManager()
    private let queue: OperationQueue
    /// Touched only on `queue`.
    private var detector = JumpDetector(minAirtimeMs: 250)
    /// Main thread only.
    private(set) var running = false
    private var minAirtimeMs = 0

    /// Called on the main thread with each jump.
    var onJump: ((JumpDetector.Jump) -> Void)?

    init() {
        queue = OperationQueue()
        queue.name = "jumps"
        queue.maxConcurrentOperationCount = 1
        queue.qualityOfService = .utility
    }

    var available: Bool { motion.isAccelerometerAvailable }

    /// Starts (or retunes) detection. Main thread.
    func start(minAirtimeMs: Int) {
        guard motion.isAccelerometerAvailable else { return }
        if running {
            if minAirtimeMs != self.minAirtimeMs {
                self.minAirtimeMs = minAirtimeMs
                queue.addOperation { [self] in detector.minAirtimeMs = max(1, minAirtimeMs) }
            }
            return
        }
        running = true
        self.minAirtimeMs = minAirtimeMs
        queue.addOperation { [self] in detector = JumpDetector(minAirtimeMs: minAirtimeMs) }
        motion.accelerometerUpdateInterval = 1.0 / 50
        motion.startAccelerometerUpdates(to: queue) { [weak self] data, _ in
            guard let self, let data else { return }
            let a = data.acceleration
            let g = (a.x * a.x + a.y * a.y + a.z * a.z).squareRoot()
            // Sample times count from boot; turn them into wall-clock UTC milliseconds.
            let wallMinusUptime = Date().timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime
            let t = Int64(((data.timestamp + wallMinusUptime) * 1000).rounded())
            if let jump = self.detector.add(.init(t: t, g: g)) {
                DispatchQueue.main.async { self.onJump?(jump) }
            }
        }
    }

    /// Main thread.
    func stop() {
        guard running else { return }
        running = false
        motion.stopAccelerometerUpdates()
        queue.addOperation { [self] in detector.reset() }
    }
}
