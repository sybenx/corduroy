import PhotosUI
import SwiftUI

/// Joining: the group code, then who you are on the mountain (name, color, picture), or "pick
/// your name" on a second phone. The server address can be changed under the code.
struct JoinView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var account: AccountService
    @State private var code = ""
    @State private var screen: JoinScreen?
    @State private var pickingName = false
    @State private var name = ""
    @State private var color: String?
    @State private var busy = false
    @State private var error: String?
    @State private var editingServer = false
    @State private var pictureItem: PhotosPickerItem?
    @State private var pictureData: Data?
    @State private var picture: UIImage?
    @FocusState private var focus: Field?

    private enum Field { case code, server, name }

    var body: some View {
        Group {
            if let screen {
                if pickingName { pickName(screen) } else { whoAreYou(screen) }
            } else {
                codeStep
            }
        }
        .environment(\.colorScheme, .light)
        // White clock and battery over the art's navy sky on the code step.
        .preferredColorScheme(screen == nil ? .dark : .light)
        .disabled(busy)
        .onAppear {
            #if DEBUG
            // `-CorduroyTestCode TEST`: straight to the name step (screenshots).
            if let c = UserDefaults.standard.string(forKey: "CorduroyTestCode"), screen == nil, code.isEmpty {
                code = c
                lookup()
            }
            #endif
        }
        .onChange(of: pictureItem) { item in
            guard let item else { return }
            Task {
                if let data = try? await item.loadTransferable(type: Data.self), let image = UIImage(data: data) {
                    pictureData = data
                    picture = image
                }
            }
        }
    }

    // MARK: - Group code

    private var codeStep: some View {
        ScrollView {
            VStack(spacing: 0) {
                ZStack(alignment: .bottom) {
                    Image("WelcomeArt")
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity)
                        .accessibilityHidden(true)
                    Image("HeshIcon")
                        .resizable()
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
                        .shadow(color: Hesh.shadowInk.opacity(0.18), radius: 10, y: 6)
                        .offset(y: 20)
                        .accessibilityHidden(true)
                }
                VStack(spacing: 0) {
                    Text("Hesh")
                        .hesh(30, .bold)
                        .foregroundStyle(Hesh.text)
                        .padding(.top, 34)
                        .accessibilityAddTraits(.isHeader)
                    Text("See where everyone is on the mountain, right now.")
                        .hesh(16)
                        .foregroundStyle(Hesh.bodyInk)
                        .multilineTextAlignment(.center)
                        .padding(.top, 6)
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Group code").hesh(13, .semibold).foregroundStyle(Hesh.muted)
                        TextField("", text: $code)
                            .hesh(20, .medium)
                            .tracking(1)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .submitLabel(.go)
                            .onSubmit(lookup)
                            .focused($focus, equals: .code)
                            .modifier(FieldStyle(focused: focus == .code, height: 54))
                            .accessibilityIdentifier("code")
                            .accessibilityLabel("Group code")
                    }
                    .padding(.top, 22)
                    errorLine
                    Button(action: lookup) {
                        if busy { ProgressView().tint(.white) } else { Text("Continue") }
                    }
                    .buttonStyle(HeshButtonStyle(kind: .primary, height: 54))
                    .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty)
                    .padding(.top, 16)
                    .accessibilityIdentifier("continue")
                    serverLine
                        .padding(.top, 14)
                }
                .padding(.horizontal, 24)
                .padding(.bottom, 24)
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Hesh.page.ignoresSafeArea())
        .ignoresSafeArea(edges: .top)
    }

    @ViewBuilder
    private var serverLine: some View {
        if editingServer {
            VStack(alignment: .leading, spacing: 6) {
                Text("Server").hesh(13, .semibold).foregroundStyle(Hesh.muted)
                TextField("ski.example.com", text: $model.serverText)
                    .hesh(17)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .submitLabel(.done)
                    .focused($focus, equals: .server)
                    .modifier(FieldStyle(focused: focus == .server, height: 48))
                    .accessibilityIdentifier("server")
            }
        } else {
            HStack(spacing: 4) {
                Text("Server: \(shortServer) ·").hesh(13.5).foregroundStyle(Hesh.muted).lineLimit(1)
                Button("Change") {
                    editingServer = true
                    focus = .server
                }
                .hesh(13.5, .semibold)
                .foregroundStyle(Hesh.link)
                .buttonStyle(.plain)
            }
        }
    }

    private var shortServer: String {
        model.serverText.replacingOccurrences(of: "https://", with: "").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    // MARK: - Who are you on the mountain?

    private func whoAreYou(_ screen: JoinScreen) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                backButton {
                    self.screen = nil
                    error = nil
                }
                Text(screen.group.name).heshLabel().padding(.top, 14)
                Text("Who are you on the mountain?")
                    .hesh(26, .bold)
                    .foregroundStyle(Hesh.text)
                    .padding(.top, 6)
                    .accessibilityAddTraits(.isHeader)
                HStack(alignment: .top, spacing: 16) {
                    picturePicker
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Your name").hesh(13, .semibold).foregroundStyle(Hesh.muted)
                        TextField("", text: $name)
                            .hesh(17)
                            .textInputAutocapitalization(.words)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .focused($focus, equals: .name)
                            .modifier(FieldStyle(focused: focus == .name, height: 48))
                            .accessibilityIdentifier("join-name")
                            .accessibilityLabel("Your name")
                    }
                }
                .padding(.top, 22)
                Text("Your color on the map").hesh(13, .semibold).foregroundStyle(Hesh.muted).padding(.top, 22)
                ColorGrid(palette: screen.palette, selected: $color).padding(.top, 10)
                preview(screen).padding(.top, 22)
                errorLine
                Button {
                    join(screen)
                } label: {
                    if busy { ProgressView().tint(.white) } else { Text("Join the group") }
                }
                .buttonStyle(HeshButtonStyle(kind: .primary, height: 54))
                .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || color == nil)
                .padding(.top, 20)
                .accessibilityIdentifier("join")
                if !screen.group.riders.isEmpty {
                    HStack(spacing: 4) {
                        Text("Joined before on another phone?").hesh(14).foregroundStyle(Hesh.muted)
                        Button("Pick your name") {
                            pickingName = true
                            error = nil
                        }
                        .hesh(14, .semibold)
                        .foregroundStyle(Hesh.link)
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("pick-your-name")
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 16)
                }
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 24)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Hesh.page.ignoresSafeArea())
    }

    private var picturePicker: some View {
        PhotosPicker(selection: $pictureItem, matching: .images) {
            VStack(spacing: 4) {
                ZStack {
                    if let picture {
                        Image(uiImage: picture).resizable().scaledToFill().frame(width: 54, height: 54).clipShape(Circle())
                    } else {
                        Circle().fill(.white)
                        Circle().strokeBorder(Hesh.muted.opacity(0.55), style: StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
                        Image(systemName: "camera").font(.system(size: 19, weight: .medium)).foregroundStyle(Hesh.muted)
                    }
                }
                .frame(width: 54, height: 54)
                Text("Picture").hesh(12).foregroundStyle(Hesh.muted)
            }
        }
        .buttonStyle(.plain)
        .padding(.top, 2)
        .accessibilityLabel(picture == nil ? "Add a picture" : "Change picture")
        .accessibilityIdentifier("join-picture")
    }

    /// "This is you on everyone's map." with your dot as it will look.
    private func preview(_ screen: JoinScreen) -> some View {
        HStack(spacing: 14) {
            ZStack {
                Circle().fill(Color(hex: color ?? "#888888") ?? .gray)
                if let picture {
                    Image(uiImage: picture).resizable().scaledToFill().clipShape(Circle())
                } else {
                    Text(String(name.trimmingCharacters(in: .whitespaces).prefix(1)).uppercased())
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(Hesh.onColor(color ?? "#888888"))
                }
            }
            .frame(width: 28, height: 28)
            .overlay(Circle().strokeBorder(.white, lineWidth: 2.5))
            .shadow(color: .black.opacity(0.25), radius: 2, y: 1)
            .accessibilityHidden(true)
            Text(Texts.alreadyIn(screen.group.riders.map(\.name)))
                .hesh(15)
                .foregroundStyle(Hesh.bodyInk)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(16)
        .background(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(.white)
                .shadow(color: Hesh.shadowInk.opacity(0.06), radius: 1, y: 1)
                .shadow(color: Hesh.shadowInk.opacity(0.1), radius: 10, y: 6)
        )
    }

    // MARK: - Pick your name

    private func pickName(_ screen: JoinScreen) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                backButton {
                    pickingName = false
                    error = nil
                }
                Text(screen.group.name).heshLabel().padding(.top, 14)
                Text("Which one is you?")
                    .hesh(26, .bold)
                    .foregroundStyle(Hesh.text)
                    .padding(.top, 6)
                    .accessibilityAddTraits(.isHeader)
                Text("This phone joins as you, with your color and your days.")
                    .hesh(15)
                    .foregroundStyle(Hesh.bodyInk)
                    .padding(.top, 6)
                errorLine
                VStack(spacing: 0) {
                    ForEach(screen.group.riders) { rider in
                        Button {
                            run { try await model.joinExisting(code: code, riderId: rider.id) }
                        } label: {
                            HStack(spacing: 12) {
                                AvatarView(url: avatarURL(rider.avatarUrl), color: rider.color, name: rider.name, size: 36)
                                Text(rider.name).hesh(16, .semibold).foregroundStyle(Hesh.text)
                                Spacer(minLength: 8)
                                Text("That's me")
                                    .hesh(14, .semibold)
                                    .foregroundStyle(Hesh.text)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 32)
                                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Hesh.press))
                            }
                            .padding(.vertical, 10)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(rider.name), that's me")
                        Rectangle().fill(Hesh.line).frame(height: 1)
                    }
                }
                .padding(.top, 18)
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 24)
        }
        .background(Hesh.page.ignoresSafeArea())
    }

    // MARK: - Pieces

    private func backButton(_ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 2) {
                Image(systemName: "chevron.left").font(.system(size: 17, weight: .semibold))
                Text("Back").hesh(15, .semibold)
            }
            .foregroundStyle(Hesh.link)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.leading, -6)
        .padding(.top, 8)
        .accessibilityLabel("Back")
    }

    @ViewBuilder
    private var errorLine: some View {
        if let error {
            Text(error)
                .hesh(14)
                .foregroundStyle(Hesh.red)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 10)
                .accessibilityIdentifier("join-error")
        }
    }

    private func avatarURL(_ reference: String?) -> URL? {
        guard let reference, !reference.isEmpty, let base = ServerAddress.normalize(model.serverText) else { return nil }
        return URL(string: reference, relativeTo: base.appendingPathComponent(""))?.absoluteURL
    }

    // MARK: - Work

    private func lookup() {
        let c = code.trimmingCharacters(in: .whitespaces)
        guard !c.isEmpty else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let s = try await model.lookup(code: c)
                screen = s
                if color == nil || s.palette.contains(where: { $0.color == color && $0.takenBy != nil }) {
                    color = s.palette.first { $0.takenBy == nil }?.color
                }
                editingServer = false
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func join(_ screen: JoinScreen) {
        guard let color else { return }
        let data = pictureData
        run {
            try await model.joinNew(code: code, name: name, color: color)
            // The picture goes up once the phone has joined (the join itself takes none).
            if let data { Task { _ = await account.setPicture(imageData: data) } }
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await work()
            } catch {
                self.error = error.localizedDescription
                // Names and colors may have changed under us: refresh the palette.
                if let s = try? await model.lookup(code: code) {
                    screen = s
                    if let c = color, s.palette.contains(where: { $0.color == c && $0.takenBy != nil }) {
                        color = s.palette.first { $0.takenBy == nil }?.color
                    }
                }
            }
        }
    }
}

/// A white text field with the design's border: ink while typing in it.
struct FieldStyle: ViewModifier {
    var focused: Bool
    var height: CGFloat = 48

    func body(content: Content) -> some View {
        content
            .foregroundStyle(Hesh.text)
            .padding(.horizontal, 16)
            .frame(height: height)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.white))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(focused ? Hesh.text : Hesh.fieldBorder, lineWidth: focused ? 1.5 : 1)
            )
    }
}
