import SwiftUI
import UIKit

@main
struct CorduroyApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        WindowGroup {
            RootView(model: AppServices.shared.model,
                     tracker: AppServices.shared.tracker,
                     uploader: AppServices.shared.uploader)
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let services = AppServices.shared
        let byLocation = launchOptions?[.location] != nil
        let state = application.applicationState
        let how = state == .background ? "in the background" : "on screen"
        services.log.add("app", "launch \(how)\(byLocation ? " by a location event" : "") (\(DeviceInfo.summary))")
        // Location work first: a background launch must re-take its location sessions right away.
        services.tracker.launched(byLocationEvent: byLocation)
        services.uploader.reconcileBackgroundTasks()
        services.applyTestHooks()
        return true
    }

    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        let services = AppServices.shared
        services.log.add("upload", "woken for finished background uploads")
        services.uploader.backgroundCompletion = completionHandler
        services.uploader.touchBackgroundSession()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        AppServices.shared.tracker.appWillTerminate()
    }
}

enum DeviceInfo {
    static var model: String {
        var info = utsname()
        uname(&info)
        let mirror = Mirror(reflecting: info.machine)
        let id = mirror.children.reduce(into: "") { s, e in
            if let v = e.value as? Int8, v != 0 { s.append(Character(UnicodeScalar(UInt8(v)))) }
        }
        return id.isEmpty ? "iPhone" : id
    }

    static var appVersion: String {
        let v = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let b = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        return "\(v) (\(b))"
    }

    @MainActor
    static var summary: String {
        "Corduroy \(appVersion), \(model), iOS \(UIDevice.current.systemVersion)"
    }
}
