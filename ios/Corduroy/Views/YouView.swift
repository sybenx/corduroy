import PhotosUI
import SwiftUI

/// Your picture, name and color as the group sees them, and who sees your photos and videos.
/// Every change goes up at once.
struct YouView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var account: AccountService
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var loaded = false
    @State private var pick: PhotosPickerItem?
    @State private var pictureProblem: String?
    @State private var nameProblem: String?
    @State private var colorProblem: String?
    @State private var photosProblem: String?
    @FocusState private var editingName: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    let pickLabel = account.avatarURL == nil ? "Add a picture" : "Change picture"
                    HStack(spacing: 18) {
                        AvatarView(url: account.avatarURL, color: account.color, name: account.name, size: 84)
                        VStack(alignment: .leading, spacing: 12) {
                            PhotosPicker(selection: $pick, matching: .images) {
                                Text(pickLabel)
                            }
                            .accessibilityIdentifier("pick-picture")
                            if account.avatarURL != nil {
                                Button("Remove picture", role: .destructive) {
                                    Task { pictureProblem = await account.removePicture() }
                                }
                                .accessibilityIdentifier("remove-picture")
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 6)
                } footer: {
                    problem(pictureProblem)
                }

                Section {
                    TextField("Your name", text: $name)
                        .textInputAutocapitalization(.words)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit(saveName)
                        .focused($editingName)
                        .accessibilityIdentifier("name")
                    if loaded && Account.cleanName(name) != account.name {
                        Button("Save name", action: saveName)
                            .accessibilityIdentifier("save-name")
                    }
                } header: {
                    Text("Name")
                } footer: {
                    problem(nameProblem)
                }

                Section {
                    ColorGrid(palette: account.palette, selected: Binding(
                        get: { account.color },
                        set: { c in
                            guard let c else { return }
                            Task { colorProblem = await account.setColor(c) }
                        }))
                    .padding(.vertical, 4)
                } header: {
                    Text("Color")
                } footer: {
                    if let colorProblem { problem(colorProblem) } else { Text("Colors someone else has are greyed out.") }
                }

                Section {
                    Toggle("Show my photos and videos to people without the code", isOn: Binding(
                        get: { account.rider?.mediaPublic ?? true },
                        set: { on in Task { photosProblem = await account.setMediaPublic(on) } }))
                        .disabled(account.rider == nil)
                        .accessibilityIdentifier("media-public")
                } footer: {
                    if let photosProblem { problem(photosProblem) } else { Text("People with the group code always see them.") }
                }

                if let p = account.loadProblem {
                    Section { Text(p).foregroundStyle(.secondary) }
                }
            }
            .navigationTitle("You")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("done")
                }
                if account.busy {
                    ToolbarItem(placement: .navigationBarLeading) { ProgressView() }
                }
            }
            .task {
                name = account.name
                await account.load()
                name = account.name
                loaded = true
            }
            .onChange(of: pick) { item in
                guard let item else { return }
                Task {
                    pictureProblem = nil
                    guard let data = try? await item.loadTransferable(type: Data.self) else {
                        pictureProblem = "That picture can't be used. Pick another one."
                        return
                    }
                    pictureProblem = await account.setPicture(imageData: data)
                    pick = nil
                }
            }
        }
    }

    private func saveName() {
        Task {
            nameProblem = await account.rename(name)
            if nameProblem == nil {
                name = account.name
                editingName = false  // done: the keyboard goes away
            }
        }
    }

    @ViewBuilder
    private func problem(_ text: String?) -> some View {
        if let text {
            Text(text).foregroundStyle(.red)
        }
    }
}

/// The rider's picture, or their color with an initial while there is none.
struct AvatarView: View {
    let url: URL?
    let color: String
    let name: String
    var size: CGFloat = 36

    var body: some View {
        ZStack {
            Circle().fill(Color(hex: color) ?? .gray)
            Text(String(name.prefix(1)).uppercased())
                .font(.system(size: size * 0.44, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
            if let url {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    }
                }
                .clipShape(Circle())
            }
        }
        .frame(width: size, height: size)
        .overlay(Circle().stroke(Color(hex: color) ?? .gray, lineWidth: max(2, size / 28)))
        .accessibilityHidden(true)
    }
}
