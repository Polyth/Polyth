import Foundation
import Observation

/// The person's decisions on their way to the server: which card is busy, which
/// is settled and which did not go through. One place, because the same request
/// may be on the home screen and in its chat at once.
@MainActor
@Observable
final class Desk {
    private(set) var busy: Set<String> = []
    private(set) var settled: Set<String> = []
    private(set) var failed: [String: Trouble] = [:]
    /// What the coach said to a pressed button, by card.
    private(set) var replies: [String: String] = [:]

    @ObservationIgnored private let link: WatchLink

    init(link: WatchLink) { self.link = link }

    /// The person has read what the coach said.
    func forget(_ card: String) { replies[card] = nil }

    func isBusy(_ key: String) -> Bool { busy.contains(key) }
    func isOpen(_ key: String) -> Bool { !settled.contains(key) }

    /// Runs one decision. When it lands the card is settled at once, before the
    /// server's next answer says so too.
    func handle(_ key: String, _ work: @escaping @MainActor () async throws -> Void) {
        guard !busy.contains(key) else { return }
        busy.insert(key)
        failed[key] = nil
        Task {
            do {
                try await work()
                settled.insert(key)
                Haptic.done.play()
            } catch {
                failed[key] = Trouble(error)
                Haptic.failed.play()
            }
            busy.remove(key)
            link.nudge.raise()
        }
    }

    func allow(_ request: Request, in chat: String) {
        handle(request.key) { [link] in try await link.allow(request, in: chat) }
    }

    func deny(_ request: Request, in chat: String) {
        handle(request.key) { [link] in try await link.deny(request, in: chat) }
    }

    func reply(_ request: Request, in chat: String, _ answers: [String: QuestionAnswer]) {
        handle(request.key) { [link] in try await link.reply(request, in: chat, answers) }
    }

    func settle(_ need: AgentNeed, run: String, of agent: String, yes: Bool? = nil, options: [String] = [], text: String? = nil) {
        let key = UUID().uuidString
        handle(need.key(of: agent, run: run)) { [link] in
            try await link.settle(need, run: run, of: agent, yes: yes, options: options, text: text, key: key)
        }
    }

    func act(_ card: CoachCard, _ action: CoachCard.Action) {
        handle(card.key) { [weak self, link] in
            let answer = try await link.act(card, action)
            if let words = answer.message { self?.replies[card.key] = words }
        }
    }
}

extension Request {
    /// The same request on every screen; the server names needs this way too.
    var key: String { "\(kind.rawValue):\(id)" }
}

extension AgentNeed {
    func key(of agent: String, run: String) -> String { "agent:\(agent):\(run):\(index)" }
}

extension CoachCard {
    var key: String { "coach:\(id)" }
}
