import Foundation

/// Times as short as a wrist needs them. The server speaks Unix milliseconds.
enum Moments {
    /// "now", "5 min", "3 h", then the weekday, then the date.
    static func ago(_ at: Double, now: Date = Date()) -> String {
        let moment = at.moment
        let seconds = now.timeIntervalSince(moment)
        switch seconds {
        case ..<60: return tr("now")
        case ..<3600: return tr("%lld min", Int(seconds / 60))
        case ..<86_400: return tr("%lld h", Int(seconds / 3600))
        case ..<518_400: return moment.formatted(style.weekday(.abbreviated))
        default: return moment.formatted(style.day().month(.abbreviated))
        }
    }

    /// "18:30" today, with the weekday or the date on another day.
    static func at(_ at: Double, now: Date = Date()) -> String {
        let moment = at.moment
        let time = moment.formatted(style.hour().minute())
        if Calendar.current.isDate(moment, inSameDayAs: now) { return time }
        let near = abs(moment.timeIntervalSince(now)) < 518_400
        return "\(moment.formatted(near ? style.weekday(.abbreviated) : style.day().month(.abbreviated))) \(time)"
    }

    private static var style: Date.FormatStyle { Date.FormatStyle(locale: WatchLanguage.locale) }
}
