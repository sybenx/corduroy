import SwiftUI

struct RootView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var uploader: Uploader
    @ObservedObject var media: MediaService
    @ObservedObject var account: AccountService

    var body: some View {
        if model.identity == nil {
            JoinView(model: model, account: account)
        } else if !model.setupDone {
            SetupView(model: model, tracker: tracker, media: media, notifier: AppServices.shared.notifier) {
                model.setupDone = true
            }
        } else {
            MainView(model: model, tracker: tracker, uploader: uploader, notifier: AppServices.shared.notifier, media: media,
                     account: account)
        }
    }
}
