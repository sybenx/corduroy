import CoreLocation
import CoreMotion
import Foundation
import UIKit

/// Every sentence the rider reads, in one place. Plain words, no tech terms, no dashes.
enum Texts {
    static func stateTitle(_ s: TrackerState) -> String {
        switch s {
        case .off: return "Off"
        case .riding: return "Riding"
        case .paused: return "Paused"
        case .stopped: return "Stopped"
        }
    }

    /// The line under the state: why it is in this state.
    static func reason(_ s: MachineState, config: TrackerConfig?, clock: ResortClock?) -> String {
        let resort = config?.trip?.resort.name
        func at(_ t: Int64) -> String { clock?.timeText(t) ?? ResortClock(timeZone: .current).timeText(t) }
        guard let note = s.note else {
            if let resort { return "Tap START when you get to \(resort)." }
            return "Tap START when you get to the mountain."
        }
        switch (s.state, note.kind) {
        case (.riding, .started): return "Started at \(at(note.t))."
        case (.riding, .moved): return "Moving again since \(at(note.t))."
        case (.riding, _): return "Recording your runs."
        case (.paused, _):
            let stillSince = note.t - Int64(note.seconds ?? 0) * 1000
            return "No movement since \(at(stillSince)). Picks up again when you move."
        case (.stopped, .boundary): return "You left \(resort ?? "the resort") at \(at(note.t))."
        case (.stopped, .dayOver):
            if let close = config?.trip?.resort.liftsClose, let clock,
               let closeAt = clock.dayOverAt(dayOf: note.t, liftsClose: close, afterMin: 0) {
                return "Lifts closed at \(at(closeAt)). Tracking ended at \(at(note.t))."
            }
            return "The day is over. Tracking ended at \(at(note.t))."
        case (.stopped, .userStop): return "You tapped STOP at \(at(note.t))."
        case (.stopped, .lowBattery): return "Battery got low at \(at(note.t))."
        case (.stopped, _): return "Tracking ended at \(at(note.t))."
        case (.off, _):
            if let resort { return "Tap START when you get to \(resort)." }
            return "Tap START when you get to the mountain."
        }
    }

    static func refusal(_ r: StartRefusal, resort: String?, clock: ResortClock?) -> String {
        switch r {
        case .alreadyTracking: return "Already tracking."
        case .noConfig: return "Can't reach the server yet. Connect to the internet once, then tap START."
        case .noTrip: return "There's no trip right now."
        case .tripNotStarted(let d): return "Your trip starts \(ResortClock.shortDate(d)). See you then."
        case .tripOver: return "This trip is over."
        case .dayOver: return "The lifts are closed for today. Tap START tomorrow."
        case .batteryLow(let pct): return "Battery is at \(pct)%. Charge up to start tracking."
        case .noFix: return "Can't find your location yet. Step outside and tap START again."
        case .outside(let m): return "You're \(distance(m)) from \(resort ?? "the resort"). START works once you're there."
        case .badConfig: return "This trip's setup can't be read, so START can't tell when the day ends. Ask whoever runs the server to check the trip."
        }
    }

    static func stopNotice(_ r: StopReason, at t: Int64, config: TrackerConfig?, clock: ResortClock?) -> String {
        let resort = config?.trip?.resort.name ?? "the resort"
        func time(_ t: Int64) -> String { clock?.timeText(t) ?? ResortClock(timeZone: .current).timeText(t) }
        switch r {
        case .boundary:
            return "You left \(resort), so tracking stopped. Tap START if you're still skiing."
        case .dayOver:
            if let close = config?.trip?.resort.liftsClose, let clock,
               let closeAt = clock.dayOverAt(dayOf: t, liftsClose: close, afterMin: 0) {
                return "The lifts closed at \(time(closeAt)), so tracking stopped at \(time(t)). See you tomorrow."
            }
            return "The day is over, so tracking stopped at \(time(t))."
        case .lowBattery:
            let pct = config?.tunables.batteryStopPct ?? 10
            return "Battery is under \(pct)%, so tracking stopped to save it. Charge up and tap START to keep going."
        case .user:
            return "Tracking stopped."
        }
    }

    static func distance(_ meters: Double) -> String {
        let metric: Bool
        if #available(iOS 16, macOS 13, *) {
            metric = Locale.current.measurementSystem == .metric
        } else {
            metric = Locale.current.usesMetricSystem
        }
        if metric {
            if meters < 1000 { return "\(Int((meters / 10).rounded()) * 10) m" }
            return "\(Int((meters / 1000).rounded())) km"
        }
        let miles = meters / 1609.344
        if miles < 0.5 { return "\(Int((meters * 3.28084 / 100).rounded()) * 100) ft" }
        if miles < 10 { return String(format: "%.1f miles", miles) }
        return "\(Int(miles.rounded())) miles"
    }

    static func noteLog(_ n: TransitionNote) -> String {
        var s = n.kind.rawValue
        if let m = n.meters { s += " \(Int(m)) m" }
        if let v = n.speed { s += String(format: " %.1f m/s", v) }
        if let sec = n.seconds { s += " after \(sec) s" }
        return s
    }

    static func authName(_ st: CLAuthorizationStatus) -> String {
        switch st {
        case .notDetermined: return "not asked yet"
        case .restricted: return "restricted"
        case .denied: return "off"
        case .authorizedAlways: return "Always"
        case .authorizedWhenInUse: return "While Using"
        @unknown default: return "unknown"
        }
    }

    static func motionName(_ st: CMAuthorizationStatus) -> String {
        switch st {
        case .notDetermined: return "not asked yet"
        case .restricted: return "restricted"
        case .denied: return "off"
        case .authorized: return "on"
        @unknown default: return "unknown"
        }
    }

    static func refreshName(_ st: UIBackgroundRefreshStatus) -> String {
        switch st {
        case .available: return "on"
        case .denied: return "off"
        case .restricted: return "restricted"
        @unknown default: return "unknown"
        }
    }

    static func ago(_ date: Date?, now: Date = Date()) -> String {
        guard let date else { return "not yet" }
        let s = Int(now.timeIntervalSince(date))
        if s < 60 { return "just now" }
        if s < 3600 { return "\(s / 60) min ago" }
        let f = DateFormatter()
        f.dateFormat = "h:mm a"
        f.locale = Locale(identifier: "en_US_POSIX")
        return f.string(from: date)
    }
}
