import Foundation

// The `/api/watch/*` contract of `@polyth/watch` (packages/watch). Every field
// the server may leave out is optional here, so a newer server never breaks an
// older watch app.

enum ChatState: String, Decodable {
    /// An agent is working on the chat right now.
    case working
    /// The chat waits for the person: an approval or a question.
    case attention
    case idle
    case error

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ChatState(rawValue: raw) ?? .idle
    }
}

struct ChatSummary: Decodable, Identifiable, Hashable {
    let id: String
    let title: String
    let projectName: String?
    let state: ChatState
    /// Unix milliseconds of the last activity.
    let updatedAt: Double?
    /// One line of the last answer.
    let preview: String?

    var updated: Date? { updatedAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
}

struct ProjectSummary: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
}

struct Overview: Decodable {
    let server: String?
    let projects: [ProjectSummary]
    let chats: [ChatSummary]
}

struct ChatMessage: Decodable, Identifiable, Hashable {
    enum Role: String, Decodable {
        case user
        case assistant
    }

    let seq: Int
    let role: Role
    let text: String
    /// The server cut a long message short; the phone shows all of it.
    let truncated: Bool?

    var id: Int { seq }
}

/// What the chat waits on: an approval of an agent action, or a question.
struct ChatRequest: Decodable, Identifiable, Hashable {
    let id: String
    let title: String
    let detail: String?
    /// Whether this request may be answered from the watch.
    let answerable: Bool?
}

struct ChatPage: Decodable {
    let chat: ChatSummary
    let messages: [ChatMessage]
    /// Earlier messages exist before the first one of this page.
    let older: Bool
    let request: ChatRequest?
}

struct SendBody: Encodable {
    let text: String
    /// Makes a repeated send (a retry after a lost answer) land once.
    let key: String
}

struct CreateBody: Encodable {
    let projectId: String
    let text: String
    let key: String
}

struct RequestReplyBody: Encodable {
    let id: String
    /// `once` approves this one action, `reject` refuses it.
    let reply: String
}

struct Created: Decodable {
    let id: String
}

struct Done: Decodable {
    let ok: Bool
}

/// The person's own inbox row of a notification; only the chat matters here.
struct NotificationTarget: Decodable {
    let sessionId: String
}

/// One sentence for the person, in place of an error code.
struct WatchProblem: Equatable {
    let symbol: String
    let title: String
    let hint: String

    /// `listing`: the chat list itself failed, so a missing route means the
    /// server has no watch package rather than a chat that is gone.
    init(_ error: Error, listing: Bool = false) {
        switch error as? WatchLinkError {
        case .needsPairing:
            symbol = "iphone.gen3"
            title = "Not connected"
            hint = "Open Polyth on your iPhone and connect to a server."
        case .phoneUnreachable:
            symbol = "iphone.slash"
            title = "iPhone not reachable"
            hint = "Keep your iPhone nearby and try again."
        case .offline:
            symbol = "wifi.slash"
            title = "Server not reachable"
            hint = "Check the watch's Wi-Fi or cellular, or keep your iPhone nearby."
        case .transport(let code) where code == "device-revoked":
            symbol = "lock"
            title = "Access removed"
            hint = "Pair your iPhone with the server again."
        case .transport:
            symbol = "wifi.exclamationmark"
            title = "Server not reachable"
            hint = "Your iPhone could not reach the server."
        case .server(let status) where status == 404 && listing:
            symbol = "arrow.up.circle"
            title = "Update the server"
            hint = "This server has no Apple Watch support yet."
        case .server(let status) where status == 404:
            symbol = "questionmark.bubble"
            title = "Chat not found"
            hint = "It may have been removed."
        case .server(let status) where status == 401 || status == 403:
            symbol = "lock"
            title = "Not allowed"
            hint = "This iPhone's access to the server does not include that."
        case .server, .invalid, .none:
            symbol = "exclamationmark.triangle"
            title = "Something went wrong"
            hint = "Try again in a moment."
        }
    }
}
