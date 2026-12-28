import Foundation
import Observation

/// What the person said and the server does not have yet.
///
/// Words spoken into a watch must not get lost: they are kept on the watch,
/// sent in order and tried again when a way opens, also after the app was
/// closed. Each letter has a key, so the server takes it once however often it
/// is sent.
@MainActor
@Observable
final class Outbox {
    enum Target: Codable, Hashable {
        case chat(String)
        case agent(String)
        case coach
        /// Starts a new chat in this project.
        case project(String)
    }

    enum State: Codable, Equatable {
        case sending
        /// No way to the server right now; it goes by itself later.
        case waiting(Trouble)
        case sent
        /// The server does not take it.
        case failed(Trouble)
    }

    struct Letter: Codable, Identifiable, Equatable {
        /// Also its key at the server.
        let id: String
        let target: Target
        let text: String
        /// Unix milliseconds.
        let at: Double
        /// The newest message of the chat when it was written.
        let after: Int
        var state: State = .sending
        /// The chat it landed in.
        var chat: String?
    }

    private(set) var letters: [Letter] = [] {
        didSet { if letters != oldValue { keep() } }
    }

    @ObservationIgnored private let link: WatchLink
    @ObservationIgnored private var working: Task<Void, Never>?
    private static let key = "outbox"

    init(link: WatchLink) {
        self.link = link
        guard let data = UserDefaults.standard.data(forKey: Self.key),
              let kept = try? JSONDecoder().decode([Letter].self, from: data) else { return }
        let now = Date().timeIntervalSince1970 * 1000
        letters = kept.filter { $0.state != .sent }.map { letter in
            // Hours later the words may no longer fit: the person decides.
            guard now - letter.at > 3_600_000 else { return letter }
            var late = letter
            late.state = .failed(.offline)
            return late
        }
    }

    @discardableResult
    func send(_ text: String, to target: Target, after seq: Int = 0) -> Letter? {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return nil }
        let letter = Letter(
            id: UUID().uuidString, target: target, text: String(words.prefix(4000)),
            at: Date().timeIntervalSince1970 * 1000, after: seq
        )
        letters.append(letter)
        work()
        return letter
    }

    func retry(_ id: String) {
        change(id) { $0.state = .sending }
        link.nudge.raise()
        work()
    }

    func discard(_ id: String) { letters.removeAll { $0.id == id } }

    func letter(_ id: String) -> Letter? { letters.first { $0.id == id } }

    /// Not delivered yet, wherever it goes.
    var undelivered: [Letter] { letters.filter { $0.state != .sent } }

    /// What belongs into this chat and is not shown by it yet.
    func letters(in chat: String, isCoach: Bool) -> [Letter] {
        letters.filter { letter in
            switch letter.target {
            case .chat(let id): return id == chat
            case .coach: return isCoach || letter.chat == chat
            case .project: return letter.chat == chat
            case .agent: return false
            }
        }
    }

    func letters(toAgent id: String) -> [Letter] { letters.filter { $0.target == .agent(id) } }

    /// The page shows these words now: its own message takes over.
    func shown(_ found: (Letter) -> Bool) {
        letters.removeAll { $0.state == .sent && found($0) }
    }

    /// Starts sending what is left; harmless when it already does.
    func work() {
        guard working == nil, undelivered.contains(where: { !$0.isFailed }) else { return }
        working = Task { [weak self] in
            await self?.deliverAll()
            self?.working = nil
        }
    }

    private func deliverAll() async {
        var failures = 0
        while let letter = letters.first(where: { $0.state != .sent && !$0.isFailed }) {
            do {
                let chat = try await deliver(letter)
                failures = 0
                change(letter.id) {
                    $0.state = .sent
                    $0.chat = chat
                }
                link.nudge.raise()
                forget(letter.id, after: 600)
            } catch {
                let trouble = Trouble(error)
                if trouble.passes {
                    failures += 1
                    change(letter.id) { $0.state = .waiting(trouble) }
                    await link.nudge.wait([1, 2, 4, 8, 15, 30][min(failures, 6) - 1])
                } else {
                    change(letter.id) { $0.state = .failed(trouble) }
                }
            }
        }
    }

    private func deliver(_ letter: Letter) async throws -> String? {
        switch letter.target {
        case .chat(let id):
            try await link.send(letter.text, to: id, key: letter.id)
            return id
        case .agent(let id):
            try await link.say(letter.text, to: id, key: letter.id)
            return nil
        case .coach:
            return try await link.tellCoach(letter.text, key: letter.id)
        case .project(let id):
            return try await link.start(in: id, letter.text, key: letter.id)
        }
    }

    /// A delivered letter whose page is never opened does not stay for ever.
    private func forget(_ id: String, after seconds: Double) {
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            self?.letters.removeAll { $0.id == id && $0.state == .sent }
        }
    }

    private func change(_ id: String, _ edit: (inout Letter) -> Void) {
        guard let index = letters.firstIndex(where: { $0.id == id }) else { return }
        edit(&letters[index])
    }

    private func keep() {
        let open = letters.filter { $0.state != .sent }
        guard !open.isEmpty, let data = try? JSONEncoder().encode(open) else {
            UserDefaults.standard.removeObject(forKey: Self.key)
            return
        }
        UserDefaults.standard.set(data, forKey: Self.key)
    }
}

extension Outbox.Letter {
    var isFailed: Bool {
        if case .failed = state { return true }
        return false
    }

    /// Whether `other` are these words; the server trims and may cut them.
    func reads(_ other: String) -> Bool {
        let start = String(text.prefix(48))
        return !start.isEmpty && other.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix(start)
    }
}
