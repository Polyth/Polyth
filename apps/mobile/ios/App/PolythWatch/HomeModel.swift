import Foundation
import Observation

/// The overview: what waits for the person, what is being worked on, the coach,
/// the agents and the chats.
@MainActor
@Observable
final class HomeModel {
    private(set) var overview: Overview?
    private(set) var loadedAt: Date?
    /// Why the last look failed; nil after a good one.
    private(set) var trouble: Trouble?
    /// Chats archived a moment ago, until the server's list agrees.
    private(set) var gone: Set<String> = []

    /// The watch face shows the same facts.
    @ObservationIgnored var glanced: ((WatchGlance) -> Void)?

    @ObservationIgnored private let link: WatchLink
    @ObservationIgnored private let desk: Desk
    @ObservationIgnored private var tag: String?
    @ObservationIgnored private var place: String?
    @ObservationIgnored private var known: Set<String>?
    /// The last answer as it came, for the next launch.
    @ObservationIgnored private var body: Data?

    private struct Kept: Codable {
        let place: String
        let at: Date
        let body: Data
    }

    private static let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("overview.plist")

    init(link: WatchLink, desk: Desk) {
        self.link = link
        self.desk = desk
    }

    var needs: [Need] { (overview?.needs ?? []).filter { desk.isOpen($0.deskKey) } }
    var agents: [AgentRow] { overview?.agents ?? [] }
    var coach: CoachRow? { overview?.coach }
    var projects: [ProjectRow] { overview?.projects ?? [] }
    var can: Abilities { overview?.can ?? .all }
    var chats: [ChatRow] { (overview?.chats ?? []).filter { !gone.contains($0.id) } }

    /// Waits for an answer that is not on a card (more than fit, or an older
    /// server that names no needs).
    var waitingChats: [ChatRow] {
        let shown = Set((overview?.needs ?? []).compactMap(\.chatId))
        return chats.filter { $0.state == .attention && !shown.contains($0.id) }
    }

    var workingChats: [ChatRow] { chats.filter { $0.state == .working } }
    var workingAgents: [AgentRow] { agents.filter { $0.phase == .working } }

    /// The other chats, newest first, pinned ones in front.
    var recentChats: [ChatRow] {
        let rest = chats.filter { $0.state != .working && $0.state != .attention && $0.id != coach?.sessionId }
        return rest.filter(\.pinned) + rest.filter { !$0.pinned }
    }

    var unreadReports: Int { agents.filter { $0.unread > 0 }.count }

    func follow() async {
        await PolythWatch.follow(link, pace: { [weak self] in
            guard let self else { return 20 }
            return workingChats.isEmpty && workingAgents.isEmpty && needs.isEmpty ? 20 : 6
        }, load: { [weak self] hold in
            try await self?.load(hold: hold)
        }, failed: { [weak self] trouble in
            self?.trouble = trouble
        })
    }

    /// Shows what the last launch saw, until the first answer is here.
    func restore() {
        guard overview == nil, !link.place.isEmpty,
              let data = try? Data(contentsOf: Self.file),
              let kept = try? PropertyListDecoder().decode(Kept.self, from: data), kept.place == link.place,
              let old = try? JSONDecoder().decode(Overview.self, from: kept.body) else { return }
        overview = old
        loadedAt = kept.at
        place = kept.place
    }

    /// Keeps the last answer when the app leaves the front.
    func keep() {
        guard let body, let place, let loadedAt else { return }
        self.body = nil
        let encoder = PropertyListEncoder()
        encoder.outputFormat = .binary
        try? encoder.encode(Kept(place: place, at: loadedAt, body: body)).write(to: Self.file, options: .atomic)
    }

    func load(hold: Int = 0) async throws -> String? {
        if place != link.place {
            // Another server: nothing of the last one stays on the screen.
            if place != nil, overview != nil {
                overview = nil
                try? FileManager.default.removeItem(at: Self.file)
            }
            place = link.place
            tag = nil
            known = nil
            body = nil
        }
        if overview == nil { restore() }
        let from = link.place
        let fresh: Overview, bytes: Data
        do {
            (fresh, bytes) = try await link.page("/api/watch/overview", tag.map { [("tag", $0)] } ?? [], hold: hold)
        } catch Trouble.missing {
            throw Trouble.outdated
        }
        // The route changed while the request was on its way.
        guard from == link.place || from.isEmpty else { return try await load() }
        place = link.place
        trouble = nil
        loadedAt = Date()
        if fresh.same { return tag }
        overview = fresh
        body = bytes
        tag = fresh.tag
        gone.formIntersection(fresh.chats.map(\.id))
        noticeNew(fresh)
        glanced?(WatchGlance(fresh, language: WatchLanguage.code))
        return tag
    }

    func archive(_ chat: ChatRow) {
        gone.insert(chat.id)
        Task {
            do {
                try await link.archive(chat.id)
                Haptic.done.play()
            } catch {
                gone.remove(chat.id)
                Haptic.failed.play()
            }
            link.nudge.raise()
        }
    }

    /// Where a tapped notification leads.
    func place(of notice: Notice) -> Route? {
        if notice.origin?.source == "agents" {
            let named = agents.filter { $0.name == notice.origin?.label }
            if let agent = named.first(where: { $0.unread > 0 || $0.asks > 0 }) ?? named.first { return .agent(agent.id) }
        }
        guard let chat = notice.sessionId, !chat.isEmpty else { return nil }
        return .chat(chat)
    }

    private func noticeNew(_ fresh: Overview) {
        let keys = Set(fresh.needs.map(\.key))
        if let known, !keys.subtracting(known).isEmpty { Haptic.notice.play() }
        known = keys
    }
}

extension Need {
    /// The key its decision has on the desk, the same as on the need's own page.
    var deskKey: String { request?.key ?? key }
}
