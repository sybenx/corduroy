import SwiftUI

/// The Hesh look (design system tokens): a quiet page, frosted white glass panels, one ink color,
/// and the riders' own colors as the only bright things on screen. Light only, like the design.
enum Hesh {
    static let page = Color(hex: "#f4f5f7")!
    static let text = Color(hex: "#1b1f26")!
    static let muted = Color(hex: "#687080")!
    static let bodyInk = Color(hex: "#3b424d")!
    static let iconInk = Color(hex: "#2b3038")!
    static let surface = Color.white.opacity(0.9)
    static let line = Color(red: 20 / 255, green: 26 / 255, blue: 36 / 255).opacity(0.08)
    static let press = Color(red: 20 / 255, green: 26 / 255, blue: 36 / 255).opacity(0.06)
    static let fieldBorder = Color(red: 20 / 255, green: 26 / 255, blue: 36 / 255).opacity(0.16)
    static let switchOff = Color(red: 20 / 255, green: 26 / 255, blue: 36 / 255).opacity(0.18)
    static let scrim = Color(red: 15 / 255, green: 20 / 255, blue: 28 / 255).opacity(0.28)
    static let green = Color(hex: "#16833d")!
    static let greenTint = Color(red: 22 / 255, green: 131 / 255, blue: 61 / 255).opacity(0.1)
    static let red = Color(hex: "#d8333a")!
    static let redTint = Color(red: 216 / 255, green: 51 / 255, blue: 58 / 255).opacity(0.1)
    static let alertRed = Color(hex: "#e5484d")!
    static let warn = Color(hex: "#95570a")!
    static let warnTint = Color(red: 240 / 255, green: 150 / 255, blue: 30 / 255).opacity(0.14)
    static let link = Color(hex: "#2368e1")!
    static let brandTrack = Color(hex: "#3ec6ff")!
    static let shadowInk = Color(red: 16 / 255, green: 24 / 255, blue: 40 / 255)

    /// Readable initials on a rider color: ink on light colors, white on the rest (web `onColor`).
    static func onColor(_ hex: String) -> Color {
        var s = hex
        if s.hasPrefix("#") { s.removeFirst() }
        guard let n = UInt32(s, radix: 16) else { return .white }
        let r = Double((n >> 16) & 255), g = Double((n >> 8) & 255), b = Double(n & 255)
        return 0.299 * r + 0.587 * g + 0.114 * b > 170 ? text : .white
    }
}

// MARK: - Type

/// The system font at the design's sizes, growing with the rider's text size setting.
struct HeshFont: ViewModifier {
    @ScaledMetric private var size: CGFloat
    private let weight: Font.Weight

    init(_ size: CGFloat, _ weight: Font.Weight) {
        _size = ScaledMetric(wrappedValue: size, relativeTo: .body)
        self.weight = weight
    }

    func body(content: Content) -> some View {
        content.font(.system(size: size, weight: weight))
    }
}

extension View {
    func hesh(_ size: CGFloat, _ weight: Font.Weight = .regular) -> some View {
        modifier(HeshFont(size, weight))
    }

    /// A frosted white panel with the one soft shadow.
    func glass(radius: CGFloat = 18) -> some View {
        background(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(Hesh.surface)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
                .shadow(color: Hesh.shadowInk.opacity(0.06), radius: 1, y: 1)
                .shadow(color: Hesh.shadowInk.opacity(0.12), radius: 12, y: 8)
        )
    }

    /// Small uppercase section label ("SKI WEEK 2026").
    func heshLabel() -> some View {
        hesh(12, .semibold).textCase(.uppercase).tracking(0.6).foregroundStyle(Hesh.muted)
    }
}

// MARK: - Buttons

/// Full-width buttons: `primary` is the ink fill, `secondary` the grey press fill.
struct HeshButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary }
    var kind: Kind = .primary
    /// 44 in cards, 54 for the one big button on a page.
    var height: CGFloat = 44
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        let big = height >= 52
        configuration.label
            .hesh(big ? 17 : 14.5, big ? .semibold : .semibold)
            .foregroundStyle(kind == .primary ? Color.white : Hesh.text)
            .frame(maxWidth: .infinity, minHeight: height)
            .background(
                RoundedRectangle(cornerRadius: big ? 14 : 12, style: .continuous)
                    .fill(kind == .primary ? Hesh.text : Hesh.press)
            )
            .contentShape(RoundedRectangle(cornerRadius: big ? 14 : 12, style: .continuous))
            .opacity(enabled ? (configuration.isPressed ? 0.85 : 1) : 0.4)
            .scaleEffect(configuration.isPressed ? 0.985 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// The small grey "Cancel", "Stop" and "Copy" buttons.
struct PillButtonStyle: ButtonStyle {
    var fill: Color = Hesh.press

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .hesh(14, .semibold)
            .foregroundStyle(Hesh.text)
            .padding(.horizontal, 14)
            .frame(minHeight: 36)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(fill))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}

/// Shrinks a little while pressed, so a row still feels like a button.
struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? Hesh.press : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

// MARK: - Pieces

/// The round icon at the left of a card: a status color on its own tint.
struct CardIcon: View {
    let systemName: String
    var tint: Color = Hesh.text
    var fill: Color = Hesh.press

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(tint)
            .frame(width: 36, height: 36)
            .background(Circle().fill(fill))
            .accessibilityHidden(true)
    }
}

/// The design's battery in a round tint, for the battery cards.
struct BatteryIcon: View {
    var tint: Color
    var fill: Color
    var level: CGFloat

    var body: some View {
        BatteryGlyph(level: level)
            .foregroundStyle(tint)
            .frame(width: 36, height: 36)
            .background(Circle().fill(fill))
            .accessibilityHidden(true)
    }
}

/// A glass card with an icon, a title, a line under it and up to two buttons (BatteryStop,
/// LocationOff, AutoStopped).
struct NoticeCard<Icon: View, Buttons: View>: View {
    let icon: Icon
    let card: Texts.Card
    @ViewBuilder var buttons: () -> Buttons

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                icon
                VStack(alignment: .leading, spacing: 2) {
                    Text(card.title).hesh(16, .bold).foregroundStyle(Hesh.text)
                    Text(card.body).hesh(14).foregroundStyle(Hesh.bodyInk).lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .accessibilityElement(children: .combine)
            HStack(spacing: 8) { buttons() }
        }
        .padding(14)
        .glass()
    }
}

/// The battery glyph from the design: an outline with a small red charge.
struct BatteryGlyph: View {
    var level: CGFloat = 0.1

    var body: some View {
        HStack(spacing: 1) {
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 2.6).stroke(lineWidth: 1.5).opacity(0.45)
                RoundedRectangle(cornerRadius: 1.3).fill(Hesh.alertRed)
                    .frame(width: max(1.5, 13 * min(1, max(0, level))), height: 7)
                    .padding(.leading, 2)
            }
            .frame(width: 17, height: 11)
            RoundedRectangle(cornerRadius: 0.6).frame(width: 1.4, height: 4).opacity(0.45)
        }
        .accessibilityHidden(true)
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
            Text(String(name.trimmingCharacters(in: .whitespaces).prefix(1)).uppercased())
                .font(.system(size: size * 0.42, weight: .bold))
                .foregroundStyle(Hesh.onColor(color))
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
        .overlay(Circle().strokeBorder(Color.black.opacity(0.06), lineWidth: 1.5))
        .accessibilityHidden(true)
    }
}

/// The rider's dot with a pulse while live (Waiting, Riding), still while paused.
struct LiveDot: View {
    let color: String
    /// The ring's color: track blue while waiting, the rider's own color while riding.
    var ring: Color? = nil
    var pulsing = true
    var paused = false
    @State private var grow = false

    var body: some View {
        ZStack {
            if pulsing {
                Circle()
                    .fill(ring ?? Color(hex: color) ?? .gray)
                    .opacity(grow ? 0 : 0.45)
                    .scaleEffect(grow ? 1.25 : 0.55)
            }
            Circle()
                .fill(Color(hex: color) ?? .gray)
                .overlay(Circle().strokeBorder(.white, lineWidth: 2.5))
                .shadow(color: .black.opacity(0.25), radius: 1.5, y: 1)
                .padding(8)
                .scaleEffect(paused ? 0.88 : 1)
            if paused {
                Image(systemName: "pause.fill")
                    .font(.system(size: 7, weight: .bold))
                    .foregroundStyle(Color(hex: "#525a68")!)
                    .frame(width: 16, height: 16)
                    .background(Circle().fill(.white).shadow(color: .black.opacity(0.3), radius: 1.5, y: 1))
                    .offset(x: 13, y: 12)
            }
        }
        .frame(width: 44, height: 44)
        .onAppear {
            guard pulsing else { return }
            withAnimation(.easeOut(duration: 2.2).repeatForever(autoreverses: false)) { grow = true }
        }
        .accessibilityHidden(true)
    }
}

/// The group's colors, six to a row: taken ones faded and struck through, yours ringed.
struct ColorGrid: View {
    let palette: [PaletteColor]
    @Binding var selected: String?

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 6), spacing: 12) {
            ForEach(palette, id: \.color) { p in
                let taken = p.takenBy != nil
                let mine = selected?.lowercased() == p.color.lowercased()
                Button {
                    selected = p.color
                } label: {
                    ZStack {
                        Circle()
                            .fill(Color(hex: p.color) ?? .gray)
                            .overlay(Circle().strokeBorder(Color.black.opacity(0.08), lineWidth: 1))
                        if taken {
                            Capsule()
                                .fill(Hesh.text)
                                .frame(height: 2)
                                .padding(.horizontal, 8)
                                .rotationEffect(.degrees(-45))
                        }
                    }
                    .opacity(taken ? 0.22 : 1)
                    .padding(mine ? 5 : 0)
                    .overlay {
                        if mine {
                            Circle().strokeBorder(Color(hex: p.color) ?? .gray, lineWidth: 2)
                        }
                    }
                    .frame(maxWidth: 46)
                    .aspectRatio(1, contentMode: .fit)
                    .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(taken)
                .accessibilityLabel(taken ? "Taken" : (mine ? "Your color" : "Color"))
                .accessibilityAddTraits(mine ? .isSelected : [])
                .accessibilityIdentifier("color-\(p.color)")
            }
        }
    }
}

/// A switch row: a line, a hint under it, the switch in the design's green.
struct SwitchRow: View {
    let title: String
    let hint: String
    @Binding var isOn: Bool
    var id: String

    var body: some View {
        Toggle(isOn: $isOn) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).hesh(15).foregroundStyle(Hesh.text)
                Text(hint).hesh(13).foregroundStyle(Hesh.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .tint(Hesh.green)
        .accessibilityIdentifier(id)
    }
}

/// A row with a square icon tile, a title and a hint (You: Group code, Server, ...).
struct InfoRow<Trailing: View>: View {
    let icon: String
    let title: String
    let hint: String
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(Hesh.text)
                .frame(width: 36, height: 36)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Hesh.press))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).hesh(15, .semibold).foregroundStyle(Hesh.text)
                Text(hint).hesh(13).foregroundStyle(Hesh.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
            trailing()
        }
        .padding(.vertical, 6)
        .contentShape(Rectangle())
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
