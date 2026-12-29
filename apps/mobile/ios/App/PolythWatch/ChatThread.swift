import Foundation

/// The messages of one chat as the watch holds them: the newest page, which the
/// server repeats only in part, and the earlier ones the person scrolled to.
struct ChatThread {
    private(set) var messages: [Message] = []
    /// There is more before the first one.
    private(set) var older = false

    /// The newest finished message the watch has; the server sends what follows.
    var newest: Int { messages.last { !$0.live }?.seq ?? 0 }

    /// Takes the newest page. False when it names a message the watch does not
    /// have: then the whole page is needed (`since` 0).
    mutating func take(_ page: ChatPage) -> Bool {
        let known = Dictionary(messages.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let sent = Dictionary(page.messages.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var current: [Message] = []
        for id in page.order {
            guard let message = sent[id] ?? known[id] else { return false }
            current.append(message)
        }
        let named = Set(page.order)
        let first = current.first?.seq ?? .max
        let earlier = messages.filter { $0.seq < first && !named.contains($0.id) && !$0.live }
        if earlier.isEmpty { older = page.older }
        messages = earlier + current
        return true
    }

    /// Takes the page before the first message.
    mutating func takeOlder(_ page: ChatPage) {
        guard let first = messages.first?.seq else { return }
        messages = page.messages.filter { $0.seq < first && !$0.live } + messages
        older = page.older
    }
}
