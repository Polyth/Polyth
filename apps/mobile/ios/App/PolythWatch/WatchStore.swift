import Foundation
import SwiftUI

enum Route: Hashable {
    case chat(String)
    case newChat
}

/// What the whole app shares: the chat list, the projects and where the person is.
@MainActor
final class WatchStore: ObservableObject {
    static let shared = WatchStore()

    @Published var path: [Route] = []
    @Published private(set) var overview: Overview?
    @Published private(set) var problem: WatchProblem?
    @Published private(set) var refreshing = false

    private let link = WatchLink.shared

    var chats: [ChatSummary] { overview?.chats ?? [] }
    var projects: [ProjectSummary] { overview?.projects ?? [] }
    var waiting: [ChatSummary] { chats.filter { $0.state == .attention } }
    var working: [ChatSummary] { chats.filter { $0.state == .working } }
    var recent: [ChatSummary] { chats.filter { $0.state != .attention && $0.state != .working } }

    func refresh() async {
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        // Learn (or confirm) the server's direct route while the iPhone is
        // near, so the watch can go on without it later.
        Task.detached { await WatchLink.shared.refreshRoute() }
        do {
            overview = try await link.get("/api/watch/overview")
            problem = nil
        } catch {
            problem = WatchProblem(error, listing: true)
        }
    }

    /// Keeps the list current while it is on screen; cancelled with its view.
    func keepFresh() async {
        while !Task.isCancelled {
            await refresh()
            let pause: UInt64 = working.isEmpty && waiting.isEmpty ? 30 : 8
            try? await Task.sleep(nanoseconds: pause * 1_000_000_000)
        }
    }

    func page(of chatID: String, before seq: Int? = nil) async throws -> ChatPage {
        var path = "/api/watch/chats/\(Self.segment(chatID))"
        if let seq { path += "?before=\(seq)" }
        return try await link.get(path)
    }

    func send(_ text: String, to chatID: String, key: String) async throws {
        let _: Done = try await link.post("/api/watch/chats/\(Self.segment(chatID))/messages", SendBody(text: text, key: key))
    }

    func create(in projectID: String, text: String, key: String) async throws -> String {
        let created: Created = try await link.post("/api/watch/chats", CreateBody(projectId: projectID, text: text, key: key))
        return created.id
    }

    func answer(_ request: ChatRequest, in chatID: String, approve: Bool) async throws {
        let body = RequestReplyBody(id: request.id, reply: approve ? "once" : "reject")
        let _: Done = try await link.post("/api/watch/chats/\(Self.segment(chatID))/request", body)
    }

    /// A notification was tapped on the watch: open the chat it is about. The
    /// payload carries only an opaque id; the server resolves it from the
    /// person's own inbox (the same read the phone does for a tapped push).
    func open(notification id: String) async {
        guard UUID(uuidString: id) != nil,
              let target: NotificationTarget = try? await link.get("/api/notifications/\(id.lowercased())") else { return }
        path = [.chat(target.sessionId)]
    }

    private static func segment(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }
}

/// A message the person sent from the watch that the chat does not show yet.
struct OutgoingMessage: Identifiable, Equatable {
    let id: String
    let text: String
    /// The newest message of the chat when this one was sent.
    let after: Int
    var failed = false
}

/// One open chat: its newest messages, earlier pages and what it waits on.
@MainActor
final class ChatModel: ObservableObject {
    let chatID: String

    @Published private(set) var chat: ChatSummary?
    @Published private(set) var messages: [ChatMessage] = []
    @Published private(set) var outgoing: [OutgoingMessage] = []
    @Published private(set) var older = false
    @Published private(set) var request: ChatRequest?
    @Published private(set) var problem: WatchProblem?
    @Published private(set) var loaded = false
    @Published private(set) var answering = false

    private let store = WatchStore.shared

    init(chatID: String) {
        self.chatID = chatID
    }

    var working: Bool { chat?.state == .working }

    /// Follows the chat while it is on screen; cancelled with its view.
    func follow() async {
        while !Task.isCancelled {
            await load()
            let pause: UInt64 = working || !outgoing.isEmpty ? 3 : 12
            try? await Task.sleep(nanoseconds: pause * 1_000_000_000)
        }
    }

    func load() async {
        do {
            let page = try await store.page(of: chatID)
            chat = page.chat
            request = page.request
            if let first = page.messages.first {
                let earlier = messages.filter { $0.seq < first.seq }
                if earlier.isEmpty { older = page.older }
                messages = earlier + page.messages
            } else if messages.isEmpty {
                older = page.older
            }
            settleOutgoing()
            problem = nil
            loaded = true
        } catch {
            if !loaded { problem = WatchProblem(error) }
        }
    }

    func loadOlder() async {
        guard older, let first = messages.first else { return }
        guard let page = try? await store.page(of: chatID, before: first.seq) else { return }
        messages = page.messages.filter { $0.seq < first.seq } + messages
        older = page.older
    }

    func send(_ text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let message = OutgoingMessage(id: UUID().uuidString, text: trimmed, after: messages.last?.seq ?? 0)
        outgoing.append(message)
        await deliver(message)
    }

    func retry(_ message: OutgoingMessage) async {
        guard let index = outgoing.firstIndex(where: { $0.id == message.id }) else { return }
        outgoing[index].failed = false
        await deliver(outgoing[index])
    }

    func discard(_ message: OutgoingMessage) {
        outgoing.removeAll { $0.id == message.id }
    }

    func answer(approve: Bool) async {
        guard let request, !answering else { return }
        answering = true
        defer { answering = false }
        do {
            try await store.answer(request, in: chatID, approve: approve)
            self.request = nil
            await load()
        } catch {
            // The server may refuse (the request is gone, or it must be
            // answered on the phone): show what the chat waits on now.
            await load()
        }
    }

    private func deliver(_ message: OutgoingMessage) async {
        do {
            // The same key on a retry: the server takes the message once.
            try await store.send(message.text, to: chatID, key: message.id)
            await load()
        } catch {
            if let index = outgoing.firstIndex(where: { $0.id == message.id }) {
                outgoing[index].failed = true
            }
        }
    }

    /// A sent message stays as "sending" until the chat itself shows it: a
    /// busy chat takes it only after its current turn.
    private func settleOutgoing() {
        outgoing.removeAll { message in
            guard !message.failed else { return false }
            let start = String(message.text.prefix(48))
            return messages.contains { $0.role == .user && $0.seq > message.after && $0.text.hasPrefix(start) }
        }
    }
}
