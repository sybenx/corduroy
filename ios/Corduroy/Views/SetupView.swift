import SwiftUI

/// One screen, one button: the system questions Corduroy needs, asked at home instead of in a lift line.
struct SetupView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var media: MediaService
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            Spacer(minLength: 12)
            Text("Ready for the mountain")
                .font(.largeTitle.bold())
            Text("Tap Continue and say yes to a few questions. Then START is all you tap each morning.")
                .foregroundStyle(.secondary)
            row("location.fill", "Location: Always", "Records your runs with your phone in your pocket.")
            row("figure.walk", "Motion", "Pauses when you stop and picks up when you move.")
            row("bell.fill", "Notifications", "Tells you when tracking ends.")
            row("photo.on.rectangle", "Photos: Allow Full Access", "Photos and videos you take while tracking show up on the map.")
            Spacer()
            Button {
                busy = true
                Task {
                    await tracker.ensurePermissions()
                    await media.requestAccess()
                    busy = false
                    model.setupDone = true
                }
            } label: {
                HStack {
                    Spacer()
                    if busy { ProgressView().tint(.white) } else { Text("Continue") }
                    Spacer()
                }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(busy)
            Button("Not now") { model.setupDone = true }
                .frame(maxWidth: .infinity)
                .disabled(busy)
        }
        .padding(24)
    }

    private func row(_ icon: String, _ title: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon)
                .font(.title3)
                .frame(width: 28)
                .foregroundStyle(Color.accentColor)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                Text(text).foregroundStyle(.secondary)
            }
        }
    }
}
