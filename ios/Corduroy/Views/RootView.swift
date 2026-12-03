import SwiftUI

struct RootView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var uploader: Uploader
    @ObservedObject var media: MediaService
    @ObservedObject var account: AccountService

    var body: some View {
        if model.identity == nil {
            JoinView(model: model)
        } else if !model.setupDone {
            SetupView(model: model, tracker: tracker, media: media)
        } else {
            MainView(model: model, tracker: tracker, uploader: uploader, notifier: AppServices.shared.notifier, media: media,
                     account: account)
        }
    }
}

extension Color {
    /// "#1e88e5" style colors from the group palette.
    init?(hex: String) {
        var s = hex.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}

struct RiderDot: View {
    let hex: String
    var size: CGFloat = 14

    var body: some View {
        Circle()
            .fill(Color(hex: hex) ?? .gray)
            .frame(width: size, height: size)
            .overlay(Circle().stroke(Color.primary.opacity(0.15), lineWidth: 1))
    }
}
