import Foundation
import Observation

/// One agent: what it does, what it reported and what it needs.
@MainActor
@Observable
final class AgentModel {
    let id: String

    private(set) var agent: AgentRow?
    private(set) var requests: [Request] = []
    private(set) var reports: [AgentReport] = []
    private(set) var older = false
    private(set) var queued: [Queued] = []
    private(set) var trouble: Trouble?
    private(set) var loaded = false
    private(set) var loadingOlder = false
    /// A switch the server has not confirmed yet.
    private(set) var busy = false

    @ObservationIgnored private let link: WatchLink
    @ObservationIgnored private let outbox: Outbox
    @ObservationIgnored private var tag: String?
    @ObservationIgnored private var sawAt: Double = 0

    init(id: String, link: WatchLink, outbox: Outbox) {
        self.id = id
        self.link = link
        self.outbox = outbox
    }

    var working: Bool { agent?.phase == .working }
    var paused: Bool { agent?.phase == .paused || agent?.phase == .stopped }

    func follow() async {
        await PolythWatch.follow(link, pace: { [weak self] in
            guard let self else { return 15 }
            return working || !outbox.letters(toAgent: id).isEmpty ? 4 : 15
        }, load: { [weak self] hold in
            try await self?.load(hold: hold)
        }, failed: { [weak self] trouble in
            self?.trouble = trouble
        })
    }

    func load(hold: Int = 0) async throws -> String? {
        let page = try await link.agentPage(id, tag: tag, hold: hold)
        if !page.same {
            agent = page.agent
            requests = page.requests
            queued = page.queued
            tag = page.tag
            // Reports the person scrolled to stay below the newest page.
            let newest = Set(page.feed.map(\.runId))
            let last = page.feed.last?.at ?? 0
            let earlier = reports.filter { !newest.contains($0.runId) && $0.at < last }
            if earlier.isEmpty { older = page.older }
            reports = page.feed + earlier
            let said = page.feed.flatMap(\.said) + queued.map(\.text)
            outbox.shown { letter in letter.target == .agent(id) && said.contains { letter.reads($0) } }
        }
        trouble = nil
        loaded = true
        markSeen()
        return tag
    }

    func loadOlder() async {
        guard older, !loadingOlder, let last = reports.last else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        guard let page = try? await link.agentPage(id, before: last.runId) else { return }
        let known = Set(reports.map(\.runId))
        reports += page.feed.filter { !known.contains($0.runId) }
        older = page.older
    }

    func say(_ text: String) { outbox.send(text, to: .agent(id)) }

    /// Starts it now, without words.
    func wake() {
        let key = UUID().uuidString
        act { [link, id] in try await link.wake(id, key: key) }
    }

    func stop() { act { [link, id] in try await link.stop(agent: id) } }
    func enable(_ on: Bool) { act { [link, id] in try await link.enable(agent: id, on) } }

    private func act(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        Task {
            do {
                try await work()
                Haptic.done.play()
            } catch {
                Haptic.failed.play()
            }
            busy = false
            link.nudge.raise()
        }
    }

    private func markSeen() {
        guard let agent, agent.unread > 0, let at = agent.at, at > sawAt else { return }
        sawAt = at
        Task { [link, id] in try? await link.seen(agent: id) }
    }
}
