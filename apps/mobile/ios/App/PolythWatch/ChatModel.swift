import Foundation
import Observation

/// One open chat.
@MainActor
@Observable
final class ChatModel {
    let id: String

    private(set) var chat: ChatRow?
    private(set) var thread = ChatThread()
    private(set) var requests: [Request] = []
    private(set) var activity: Activity?
    private(set) var replies: Replies?
    private(set) var suggestion: String?
    private(set) var queued: [Queued] = []
    private(set) var trouble: Trouble?
    private(set) var loaded = false
    private(set) var loadingOlder = false
    /// The person asked the running turn to stop and it has not yet.
    private(set) var stopping = false

    @ObservationIgnored private let link: WatchLink
    @ObservationIgnored private let outbox: Outbox
    @ObservationIgnored private var tag: String?
    @ObservationIgnored private var readUpTo = 0

    init(id: String, link: WatchLink, outbox: Outbox) {
        self.id = id
        self.link = link
        self.outbox = outbox
    }

    var messages: [Message] { thread.messages }
    var working: Bool { chat?.state == .working || activity != nil }
    /// The newest finished answer, for reading aloud.
    var lastAnswer: Message? { messages.last { $0.role == .assistant && !$0.live && !$0.aside } }

    func follow() async {
        await PolythWatch.follow(link, pace: { [weak self] in
            guard let self else { return 12 }
            return working || !outbox.undelivered.isEmpty ? 3 : 12
        }, load: { [weak self] hold in
            try await self?.load(hold: hold)
        }, failed: { [weak self] trouble in
            self?.trouble = trouble
        })
    }

    func load(hold: Int = 0) async throws -> String? {
        var page = try await link.chatPage(id, since: thread.newest, tag: tag, hold: hold)
        if !page.same {
            var next = thread
            if !next.take(page) {
                // The page names a message the watch never got: read all of it.
                page = try await link.chatPage(id, since: 0, tag: nil, hold: 0)
                next = ChatThread()
                _ = next.take(page)
            }
            thread = next
            chat = page.chat
            requests = page.requests
            activity = page.activity
            replies = page.replies
            suggestion = page.suggestion
            queued = page.queued
            tag = page.tag
            if !working { stopping = false }
            let messages = thread.messages, queued = queued
            outbox.shown { letter in
                (letter.chat == id || letter.target == .chat(id))
                    && (queued.contains { letter.reads($0.text) }
                        || messages.contains { $0.role == .user && $0.seq > letter.after && letter.reads($0.text ?? "") })
            }
        }
        trouble = nil
        loaded = true
        markRead()
        return tag
    }

    func loadOlder() async {
        guard thread.older, !loadingOlder, let first = messages.first else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        guard let page = try? await link.chatPage(id, before: first.seq) else { return }
        thread.takeOlder(page)
    }

    func send(_ text: String) {
        outbox.send(text, to: .chat(id), after: thread.newest)
    }

    func stop() {
        stopping = true
        act { [link, id] in try await link.stop(id) } failed: { [weak self] in self?.stopping = false }
    }

    func resume() { act { [link, id] in try await link.resume(id) } }

    private func act(_ work: @escaping @MainActor () async throws -> Void, failed: (() -> Void)? = nil) {
        Task {
            do {
                try await work()
                Haptic.done.play()
            } catch {
                failed?()
                Haptic.failed.play()
            }
            link.nudge.raise()
        }
    }

    /// The person is looking at it, so it is read everywhere.
    private func markRead() {
        let seq = thread.newest
        guard seq > readUpTo, (chat?.unread ?? 0) > 0 else { return }
        readUpTo = seq
        Task { [link, id] in try? await link.read(id, upTo: seq) }
    }
}
