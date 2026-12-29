import Foundation

/// What the watch face shows: how much waits, what is first and how the day
/// goes. Small and without the words of any chat beyond one title.
struct WatchGlance: Codable, Equatable {
    struct Coach: Codable, Equatable {
        var name: String
        var done: Int
        var total: Int
        var next: String?
        var nextAt: Double?

        var part: Double { total > 0 ? min(1, Double(done) / Double(total)) : 0 }
    }

    /// Approvals and questions that wait for the person.
    var waiting = 0
    /// Who asks first.
    var first: String?
    var working = 0
    /// Agents with a report the person has not read.
    var reports = 0
    var coach: Coach?
    /// Unix milliseconds of the server's answer.
    var at: Double = 0
    /// The language of the app, for the widgets' own words.
    var language: String?

    init() {}

    init(_ overview: Overview, language: String) {
        // A need the overview had no room for still waits in its chat.
        let asking = overview.chats.filter { $0.state == .attention }.count + (overview.agents ?? []).filter { $0.asks > 0 }.count
        waiting = max(overview.needs.count, asking)
        first = overview.needs.first?.name ?? overview.chats.first { $0.state == .attention }?.title
        working = overview.chats.filter { $0.state == .working }.count + (overview.agents ?? []).filter { $0.phase == .working }.count
        reports = (overview.agents ?? []).filter { $0.unread > 0 }.count
        coach = overview.coach.map {
            Coach(name: $0.name, done: $0.ring.done, total: $0.ring.total, next: $0.next?.title, nextAt: $0.next?.at)
        }
        at = overview.now ?? Date().timeIntervalSince1970 * 1000
        self.language = language
    }

    /// The same to look at: a new minute alone is no reason to redraw a face.
    func looksLike(_ other: WatchGlance) -> Bool {
        var same = other
        same.at = at
        return same == self
    }
}
