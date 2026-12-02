import Foundation

/// When this install stops opening. A free-signed build carries an `embedded.mobileprovision` (a
/// signed blob around an XML plist) whose `ExpirationDate` is 7 days after Xcode made the profile.
/// Xcode may reuse a profile that is still valid, so the real date can be sooner than 7 days
/// after the last install: always read it, never assume it.
enum InstallInfo {
    /// This app's own profile date, or nil when there is none (simulator, App Store, TestFlight).
    static func expirationDate(bundle: Bundle = .main) -> Date? {
        guard let url = bundle.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url) else { return nil }
        return expirationDate(fromProfile: data)
    }

    /// The profile's ExpirationDate, or nil when there is no readable profile.
    static func expirationDate(fromProfile data: Data) -> Date? {
        guard let start = data.range(of: Data("<?xml".utf8)),
              let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex) else { return nil }
        let xml = data.subdata(in: start.lowerBound..<end.upperBound)
        guard let plist = try? PropertyListSerialization.propertyList(from: xml, options: [], format: nil),
              let dict = plist as? [String: Any] else { return nil }
        return dict["ExpirationDate"] as? Date
    }

    /// Warn on the main screen this long before the install stops opening.
    static let warnBeforeS: TimeInterval = 48 * 3600
    /// The reminder notification goes out this long before.
    static let notifyBeforeS: TimeInterval = 24 * 3600

    static func needsWarning(expires: Date?, now: Date) -> Bool {
        guard let expires else { return false }
        return expires.timeIntervalSince(now) < warnBeforeS
    }

    /// When the reminder should go off, or nil when it is too late for one (the screen warns).
    static func reminderDate(expires: Date?, now: Date) -> Date? {
        guard let expires else { return nil }
        let fire = expires.addingTimeInterval(-notifyBeforeS)
        return fire.timeIntervalSince(now) > 60 ? fire : nil
    }

    // MARK: - Words

    /// "This install works until Sat, Dec 5, 3:12 PM."
    static func untilText(_ d: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
        let f = formatter(calendar, locale)
        f.setLocalizedDateFormatFromTemplate("EEEMMMdjmm")
        return "This install works until \(f.string(from: d))."
    }

    /// "This install stops working tomorrow at 3:12 PM. Plug the phone into the Mac and ..."
    static func warningText(_ d: Date, now: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
        "This install stops working \(dayAndTime(d, from: now, calendar: calendar, locale: locale)). "
            + "Plug the phone into the Mac and reinstall before then."
    }

    /// "today at 3:12 PM", "tomorrow at 3:12 PM" or "Saturday at 3:12 PM" (only used within a week).
    static func dayAndTime(_ d: Date, from now: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
        let f = formatter(calendar, locale)
        f.dateStyle = .none
        f.timeStyle = .short
        let time = f.string(from: d)
        if calendar.isDate(d, inSameDayAs: now) { return "today at \(time)" }
        if let next = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(d, inSameDayAs: next) {
            return "tomorrow at \(time)"
        }
        f.setLocalizedDateFormatFromTemplate("EEEE")
        return "\(f.string(from: d)) at \(time)"
    }

    private static func formatter(_ calendar: Calendar, _ locale: Locale) -> DateFormatter {
        let f = DateFormatter()
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.locale = locale
        return f
    }
}
