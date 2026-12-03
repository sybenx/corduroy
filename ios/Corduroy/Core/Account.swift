import Foundation

/// The "You" screen's rules, kept plain so they are tested on the Mac.
enum Account {
    /// The colors to offer, and which ones someone else already has: the group's palette as the
    /// server gives it (contract 0.6.1), else the one this phone kept at join. Only for an older
    /// server and a phone that joined before either: the server's usual palette plus every color in use.
    static func palette(server: [String]?, saved: [String]?, riders: [Rider], me: String) -> [PaletteColor] {
        let colors: [String]
        if let list = server ?? saved, !list.isEmpty {
            colors = list
        } else {
            var guess = defaultPalette
            for r in riders where !guess.contains(r.color) { guess.append(r.color) }
            colors = guess
        }
        return colors.map { c in
            PaletteColor(color: c, takenBy: riders.first { $0.color == c && $0.id != me }?.id)
        }
    }

    /// The server's usual palette (groups made without their own), only for an older server that
    /// doesn't send the group's palette, to a phone that didn't keep it at join.
    static let defaultPalette = [
        "#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231", "#911eb4",
        "#42d4f4", "#f032e6", "#bfef45", "#fabed4", "#469990", "#9a6324",
    ]

    enum Field {
        case name, color, photos, picture
    }

    /// What went wrong, in plain words.
    static func message(_ error: Error, for field: Field) -> String {
        guard let e = error as? APIClient.Failure else { return "Something went wrong. Try again." }
        switch e {
        case .network:
            return "Can't reach the server. Try again when you have signal."
        case .badBody:
            return "The server answered in a way this app can't read."
        case .http(let status, let code, _):
            switch (status, code, field) {
            case (409, "name_taken", _): return "Someone in your group already has that name."
            case (409, "color_taken", _): return "Someone in your group already has that color."
            case (401, _, _): return "This phone needs to join the group again."
            case (413, _, .picture): return "That picture is too big. Pick a smaller one."
            case (422, _, .picture): return "That picture can't be used. Pick another one."
            case (422, _, .name): return "Type a name first."
            case (422, _, .color): return "That color isn't one of your group's colors."
            default: return "Something went wrong. Try again."
            }
        }
    }

    /// A name worth sending: trimmed, not empty, at most 32 characters (the contract's limit).
    static func cleanName(_ s: String) -> String? {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, t.count <= 32 else { return nil }
        return t
    }
}
