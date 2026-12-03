import SwiftUI

/// Group code, then a name and color (or "that's me" on a second phone). Server address editable.
struct JoinView: View {
    @ObservedObject var model: AppModel
    @State private var code = ""
    @State private var screen: JoinScreen?
    @State private var name = ""
    @State private var color: String?
    @State private var busy = false
    @State private var error: String?
    @FocusState private var codeFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                if let screen {
                    riderForm(screen)
                } else {
                    codeForm
                }
                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.circle")
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle(screen?.group.name ?? "Corduroy")
            .toolbar {
                if screen != nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Back") {
                            screen = nil
                            error = nil
                        }
                    }
                }
            }
            .disabled(busy)
        }
    }

    private var codeForm: some View {
        Group {
            Section {
                Text("Track your ski day with your group. Everyone shows up on one map.")
                    .foregroundStyle(.secondary)
            }
            Section {
                TextField("Group code", text: $code)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($codeFocused)
                    .submitLabel(.go)
                    .onSubmit(lookup)
            } header: {
                Text("Group code")
            } footer: {
                Text("Ask whoever set up the trip.")
            }
            Section {
                TextField("Server", text: $model.serverText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
            } header: {
                Text("Server")
            }
            Section {
                Button(action: lookup) {
                    HStack {
                        Text("Continue")
                        Spacer()
                        if busy { ProgressView() }
                    }
                }
                .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .onAppear { codeFocused = code.isEmpty }
    }

    @ViewBuilder
    private func riderForm(_ screen: JoinScreen) -> some View {
        Section("Your name") {
            TextField("Name", text: $name)
                .textInputAutocapitalization(.words)
        }
        Section("Your color") {
            ColorGrid(palette: screen.palette, selected: $color)
                .padding(.vertical, 6)
        }
        Section {
            Button {
                guard let color else { return }
                run { try await model.joinNew(code: code, name: name, color: color) }
            } label: {
                HStack {
                    Text("Join")
                    Spacer()
                    if busy { ProgressView() }
                }
            }
            .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || color == nil)
        }
        if !screen.group.riders.isEmpty {
            Section {
                ForEach(screen.group.riders) { rider in
                    Button {
                        run { try await model.joinExisting(code: code, riderId: rider.id) }
                    } label: {
                        HStack(spacing: 10) {
                            RiderDot(hex: rider.color)
                            Text(rider.name).foregroundStyle(.primary)
                            Spacer()
                            Text("That's me").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                }
            } header: {
                Text("Already joined on another phone?")
            }
        }
    }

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
                color = s.palette.first { $0.takenBy == nil }?.color
            } catch {
                self.error = error.localizedDescription
            }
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

struct ColorGrid: View {
    let palette: [PaletteColor]
    @Binding var selected: String?

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 12)], spacing: 12) {
            ForEach(palette, id: \.color) { p in
                let taken = p.takenBy != nil
                Button {
                    selected = p.color
                } label: {
                    ZStack {
                        Circle()
                            .fill(Color(hex: p.color) ?? .gray)
                            .frame(width: 40, height: 40)
                            .opacity(taken ? 0.25 : 1)
                        if selected == p.color {
                            Circle().stroke(Color.primary, lineWidth: 3).frame(width: 46, height: 46)
                        }
                        if taken {
                            Image(systemName: "xmark").font(.caption.bold()).foregroundStyle(.secondary)
                        }
                    }
                    .frame(width: 48, height: 48)
                }
                .buttonStyle(.plain)
                .disabled(taken)
                .accessibilityLabel(taken ? "Taken" : "Color \(p.color)")
                .accessibilityIdentifier("color-\(p.color)")
            }
        }
    }
}
