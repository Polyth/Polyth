import Foundation

// The `/api/watch/*` contract of `@polyth/watch` (packages/watch), version 2.
// A field the server may leave out has a calm default, an unknown word reads as
// the quietest one and an entry that cannot be read is left out, so neither an
// older nor a newer server breaks the app.

struct Unreadable: Decodable {}

extension KeyedDecodingContainer {
    func maybe<T: Decodable>(_ key: Key, as type: T.Type = T.self) -> T? {
        (try? decodeIfPresent(T.self, forKey: key)) ?? nil
    }

    func flag(_ key: Key) -> Bool { maybe(key, as: Bool.self) ?? false }

    func word<T: RawRepresentable>(_ key: Key, or calm: T) -> T where T.RawValue == String {
        maybe(key, as: String.self).flatMap(T.init(rawValue:)) ?? calm
    }

    /// The entries that can be read; the others are skipped.
    func list<T: Decodable>(_ key: Key, of type: T.Type = T.self) -> [T] {
        guard var rows = try? nestedUnkeyedContainer(forKey: key) else { return [] }
        var found: [T] = []
        while !rows.isAtEnd {
            if let row = try? rows.decode(T.self) {
                found.append(row)
            } else if (try? rows.decode(Unreadable.self)) == nil {
                break
            }
        }
        return found
    }
}

extension Double {
    /// The server speaks Unix milliseconds.
    var moment: Date { Date(timeIntervalSince1970: self / 1000) }
}

// MARK: Chats

struct ChatRow: Decodable, Identifiable, Hashable {
    enum State: String {
        /// Waits for the person: an approval or a question.
        case attention
        case working
        case error
        case idle
    }

    let id: String
    let title: String
    let projectName: String?
    let state: State
    let updatedAt: Double?
    /// One plain line: what was said last.
    let preview: String?
    /// That line is the person's own.
    let mine: Bool
    let unread: Int
    let pinned: Bool
    let paused: Bool
    /// Since when the running turn works.
    let since: Double?

    private enum Key: String, CodingKey {
        case id, title, projectName, state, updatedAt, preview, mine, unread, pinned, paused, since
    }

    init(from decoder: Decoder) throws {
        let row = try decoder.container(keyedBy: Key.self)
        id = try row.decode(String.self, forKey: .id)
        title = row.maybe(.title) ?? ""
        projectName = row.maybe(.projectName)
        state = row.word(.state, or: .idle)
        updatedAt = row.maybe(.updatedAt)
        preview = row.maybe(.preview)
        mine = row.flag(.mine)
        unread = row.maybe(.unread) ?? 0
        pinned = row.flag(.pinned)
        paused = row.flag(.paused)
        since = row.maybe(.since)
    }
}

struct ProjectRow: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
}

/// One piece of an answer, small enough for a wrist. Inline Markdown stays in
/// `text`.
struct Block: Decodable, Hashable {
    enum Kind: String {
        case paragraph = "p", heading = "h", item = "li", quote = "q", code, row, rule = "hr"
        /// Something the watch does not draw; `text` names what it is.
        case skip
    }

    let kind: Kind
    let text: String
    let depth: Int
    let number: Int?
    let done: Bool?
    let language: String?
    let cells: [String]

    private enum Key: String, CodingKey { case k, t, d, n, done, lang, c }

    init(from decoder: Decoder) throws {
        let block = try decoder.container(keyedBy: Key.self)
        kind = block.word(.k, or: .paragraph)
        text = block.maybe(.t) ?? ""
        depth = max(1, block.maybe(.d) ?? 1)
        number = block.maybe(.n)
        done = block.maybe(.done)
        language = block.maybe(.lang)
        cells = block.list(.c)
    }

    init(_ kind: Kind, _ text: String) {
        self.kind = kind
        self.text = text
        depth = 1
        number = nil
        done = nil
        language = nil
        cells = []
    }
}

struct Message: Decodable, Identifiable, Hashable {
    enum Role: String { case user, assistant }

    let id: String
    let seq: Int
    let role: Role
    let text: String?
    let blocks: [Block]
    /// Cut short here; the whole message has a page of its own.
    let truncated: Bool
    let at: Double?
    /// Still being written.
    let live: Bool
    /// A short remark on the way to the answer that follows.
    let aside: Bool
    let files: Int

    private enum Key: String, CodingKey { case id, seq, role, text, blocks, truncated, at, live, aside, files }

    init(from decoder: Decoder) throws {
        let message = try decoder.container(keyedBy: Key.self)
        seq = message.maybe(.seq) ?? 0
        role = message.word(.role, or: .assistant)
        id = message.maybe(.id) ?? "\(role.rawValue)-\(seq)"
        text = message.maybe(.text)
        let read: [Block] = message.list(.blocks)
        // A server from before version 2 sends every message as plain words.
        blocks = read.isEmpty && role == .assistant ? (text.map { [Block(.paragraph, $0)] } ?? []) : read
        truncated = message.flag(.truncated)
        at = message.maybe(.at)
        live = message.flag(.live)
        aside = message.flag(.aside)
        files = message.maybe(.files) ?? 0
    }
}

struct Activity: Decodable, Hashable {
    enum Kind: String { case starting, thinking, writing, tool }
    let kind: Kind
    let tool: String?
    let text: String?
    let since: Double?

    private enum Key: String, CodingKey { case kind, tool, text, since }

    init(from decoder: Decoder) throws {
        let activity = try decoder.container(keyedBy: Key.self)
        kind = activity.word(.kind, or: .thinking)
        tool = activity.maybe(.tool)
        text = activity.maybe(.text)
        since = activity.maybe(.since)
    }
}

/// Ready answers the last message offers.
struct Replies: Decodable, Hashable {
    struct Option: Decodable, Hashable {
        let label: String
        let detail: String?
        /// What is sent when it is picked.
        let send: String
    }

    let title: String?
    let options: [Option]

    private enum Key: String, CodingKey { case title, options }

    init(from decoder: Decoder) throws {
        let replies = try decoder.container(keyedBy: Key.self)
        title = replies.maybe(.title)
        options = replies.list(.options)
    }
}

struct Queued: Decodable, Identifiable, Hashable {
    let id: String
    let text: String
}

struct ChatPage: Decodable {
    /// Nothing changed since `tag`.
    let same: Bool
    let tag: String?
    let chat: ChatRow?
    let messages: [Message]
    /// The ids of the whole page in order, including messages not sent again.
    let order: [String]
    let older: Bool
    let requests: [Request]
    let activity: Activity?
    let replies: Replies?
    let suggestion: String?
    let queued: [Queued]

    private enum Key: String, CodingKey {
        case same, tag, chat, messages, order, older, requests, request, activity, replies, suggestion, queued
    }

    init(from decoder: Decoder) throws {
        let page = try decoder.container(keyedBy: Key.self)
        same = page.flag(.same)
        tag = page.maybe(.tag)
        chat = same ? page.maybe(.chat) : try page.decode(ChatRow.self, forKey: .chat)
        messages = page.list(.messages)
        order = page.contains(.order) ? page.list(.order) : messages.map(\.id)
        older = page.flag(.older)
        requests = page.contains(.requests) ? page.list(.requests) : [page.maybe(.request, as: Request.self)].compactMap { $0 }
        activity = page.maybe(.activity)
        replies = page.maybe(.replies)
        suggestion = page.maybe(.suggestion)
        queued = page.list(.queued)
    }
}

/// One whole message or report, page by page.
struct WholeText: Decodable {
    let blocks: [Block]
    let next: Int?
    /// The rest exists only on the server's own page.
    let cut: Bool

    private enum Key: String, CodingKey { case blocks, next, cut, text }

    init(from decoder: Decoder) throws {
        let whole = try decoder.container(keyedBy: Key.self)
        let read: [Block] = whole.list(.blocks)
        blocks = read.isEmpty ? (whole.maybe(.text, as: String.self).map { [Block(.paragraph, $0)] } ?? []) : read
        next = whole.maybe(.next)
        cut = whole.flag(.cut)
    }
}

// MARK: What waits for the person

struct Question: Decodable, Identifiable, Hashable {
    enum Kind: String { case single, multi, text }

    struct Option: Decodable, Identifiable, Hashable {
        let value: String
        let label: String
        let detail: String?
        var id: String { value }
    }

    let id: String
    let title: String?
    let text: String
    let kind: Kind
    let options: [Option]
    let required: Bool
    /// An answer in the person's own words is welcome too.
    let other: Bool

    private enum Key: String, CodingKey { case id, title, text, kind, options, required, other }

    init(from decoder: Decoder) throws {
        let question = try decoder.container(keyedBy: Key.self)
        id = try question.decode(String.self, forKey: .id)
        title = question.maybe(.title)
        text = question.maybe(.text) ?? ""
        kind = question.word(.kind, or: .text)
        options = question.list(.options)
        required = question.maybe(.required) ?? true
        other = question.flag(.other)
    }
}

/// An agent asks before it acts, or needs to know something.
struct Request: Decodable, Identifiable, Hashable {
    enum Kind: String { case permission, question, secret }
    enum Risk: String { case low, medium, high }
    /// `confirm`: Allow only after a deliberate second step.
    enum Allow: String { case tap, confirm }
    /// Why it is answered on a bigger screen.
    enum Elsewhere: String { case outgoing, long, secret, scope }

    let id: String
    let title: String
    let detail: String?
    let kind: Kind
    let chatId: String?
    let at: Double?
    let risk: Risk?
    let reasons: [String]
    let allow: Allow?
    let elsewhere: Elsewhere?
    /// Proof that exactly this was on the screen; goes back with an approval.
    let seen: String?
    let questions: [Question]

    private enum Key: String, CodingKey {
        case id, title, detail, kind, chatId, at, risk, reasons, allow, elsewhere, seen, questions, answerable
    }

    init(from decoder: Decoder) throws {
        let request = try decoder.container(keyedBy: Key.self)
        id = try request.decode(String.self, forKey: .id)
        title = request.maybe(.title) ?? ""
        detail = request.maybe(.detail)
        let named: Kind? = request.maybe(.kind, as: String.self).flatMap(Kind.init(rawValue:))
        kind = named ?? .permission
        chatId = request.maybe(.chatId)
        at = request.maybe(.at)
        risk = request.maybe(.risk, as: String.self).flatMap(Risk.init(rawValue:))
        reasons = request.list(.reasons)
        seen = request.maybe(.seen)
        questions = request.list(.questions)
        let offered: Allow? = request.maybe(.allow, as: String.self).flatMap(Allow.init(rawValue:))
        // A server from before version 2 says only whether Allow may be offered.
        allow = offered ?? (named == nil && request.flag(.answerable) ? .tap : nil)
        elsewhere = request.maybe(.elsewhere, as: String.self).flatMap(Elsewhere.init(rawValue:))
    }
}

/// What an agent's report leaves with the person. Without a `kind` it is a
/// thing to do, settled by saying it is done.
struct AgentNeed: Decodable, Hashable, Identifiable {
    enum Kind: String {
        /// Yes or no, or one of `options`.
        case decision
        /// One or several of `options`, or the person's own words.
        case question
    }

    let runId: String?
    let index: Int
    let text: String
    let kind: Kind?
    let options: [String]
    let many: Bool
    let detail: String?
    let done: Bool

    var id: String { "\(runId ?? ""):\(index)" }

    private enum Key: String, CodingKey { case runId, index, text, kind, options, many, detail, done }

    init(from decoder: Decoder) throws {
        let need = try decoder.container(keyedBy: Key.self)
        runId = need.maybe(.runId)
        index = need.maybe(.index) ?? 0
        text = need.maybe(.text) ?? ""
        kind = need.maybe(.kind, as: String.self).flatMap(Kind.init(rawValue:))
        options = need.list(.options)
        many = need.flag(.many)
        detail = need.maybe(.detail)
        done = need.flag(.done)
    }
}

/// A card the coach leaves for the person, with its buttons.
struct CoachCard: Decodable, Identifiable, Hashable {
    struct Action: Decodable, Identifiable, Hashable {
        let id: String
        let title: String
    }

    let id: String
    let title: String
    let body: String
    let at: Double?
    let actions: [Action]
    let answered: String?

    private enum Key: String, CodingKey { case id, title, body, at, actions, answered }

    init(from decoder: Decoder) throws {
        let card = try decoder.container(keyedBy: Key.self)
        id = try card.decode(String.self, forKey: .id)
        title = card.maybe(.title) ?? ""
        body = card.maybe(.body) ?? ""
        at = card.maybe(.at)
        actions = card.list(.actions)
        answered = card.maybe(.answered)
    }
}

struct Need: Decodable, Identifiable, Hashable {
    enum Source: String { case chat, agent, coach }

    let key: String
    let from: Source
    let name: String
    let at: Double?
    let chatId: String?
    let agentId: String?
    let request: Request?
    let need: AgentNeed?
    let card: CoachCard?

    var id: String { key }

    private enum Key: String, CodingKey { case key, from, name, at, chatId, agentId, request, need, card }

    init(from decoder: Decoder) throws {
        let row = try decoder.container(keyedBy: Key.self)
        key = try row.decode(String.self, forKey: .key)
        from = row.word(.from, or: .chat)
        name = row.maybe(.name) ?? ""
        at = row.maybe(.at)
        chatId = row.maybe(.chatId)
        agentId = row.maybe(.agentId)
        request = row.maybe(.request)
        need = row.maybe(.need)
        card = row.maybe(.card)
    }
}

// MARK: Agents

struct AgentRow: Decodable, Identifiable, Hashable {
    enum Phase: String {
        case review, needsYou = "needs-you", stopped, working, alert, unread, idle, paused, draft
    }

    let id: String
    let name: String
    let icon: String?
    let color: String?
    let phase: Phase
    /// What it does right now, in one line.
    let activity: String?
    let since: Double?
    let unread: Int
    let headline: String?
    let at: Double?
    let nextWake: Double?
    let asks: Int
    let description: String?

    private enum Key: String, CodingKey {
        case id, name, icon, color, phase, activity, since, unread, headline, at, nextWake, asks, description
    }

    init(from decoder: Decoder) throws {
        let row = try decoder.container(keyedBy: Key.self)
        id = try row.decode(String.self, forKey: .id)
        name = row.maybe(.name) ?? ""
        icon = row.maybe(.icon)
        color = row.maybe(.color)
        phase = row.word(.phase, or: .idle)
        activity = row.maybe(.activity)
        since = row.maybe(.since)
        unread = row.maybe(.unread) ?? 0
        headline = row.maybe(.headline)
        at = row.maybe(.at)
        nextWake = row.maybe(.nextWake)
        asks = row.maybe(.asks) ?? 0
        description = row.maybe(.description)
    }
}

/// One wake of an agent and what came of it.
struct AgentReport: Decodable, Identifiable, Hashable {
    let runId: String
    let at: Double
    let status: String
    let signal: String?
    /// What the person told it in that run.
    let said: [String]
    let headline: String?
    let blocks: [Block]
    let cut: Bool
    let sessionId: String?
    let unread: Bool
    let activity: String?
    /// Why it failed, in the person's language.
    let problem: String?
    let needs: [AgentNeed]

    var id: String { runId }

    private enum Key: String, CodingKey {
        case runId, at, status, signal, said, headline, blocks, cut, sessionId, unread, activity, problem, needs
    }

    init(from decoder: Decoder) throws {
        let report = try decoder.container(keyedBy: Key.self)
        runId = try report.decode(String.self, forKey: .runId)
        at = report.maybe(.at) ?? 0
        status = report.maybe(.status) ?? ""
        signal = report.maybe(.signal)
        said = report.list(.said)
        headline = report.maybe(.headline)
        blocks = report.list(.blocks)
        cut = report.flag(.cut)
        sessionId = report.maybe(.sessionId)
        unread = report.flag(.unread)
        activity = report.maybe(.activity)
        problem = report.maybe(.problem)
        needs = report.list(.needs)
    }
}

struct AgentPage: Decodable {
    let same: Bool
    let tag: String?
    let agent: AgentRow?
    let requests: [Request]
    let needs: [AgentNeed]
    let feed: [AgentReport]
    let older: Bool
    let queued: [Queued]

    private enum Key: String, CodingKey { case same, tag, agent, requests, needs, feed, older, queued }

    init(from decoder: Decoder) throws {
        let page = try decoder.container(keyedBy: Key.self)
        same = page.flag(.same)
        tag = page.maybe(.tag)
        agent = same ? page.maybe(.agent) : try page.decode(AgentRow.self, forKey: .agent)
        requests = page.list(.requests)
        needs = page.list(.needs)
        feed = page.list(.feed)
        older = page.flag(.older)
        queued = page.list(.queued)
    }
}

// MARK: Coach

struct CoachRing: Decodable, Hashable {
    let done: Int
    let total: Int
    var part: Double { total > 0 ? min(1, Double(done) / Double(total)) : 0 }
}

struct CoachItem: Decodable, Identifiable, Hashable {
    /// `other`: something a newer server lists; it is shown, not ticked off.
    enum Kind: String { case task, practice, other }

    let kind: Kind
    let itemId: String
    let title: String
    let detail: String?
    let minutes: Int?
    let at: Double?
    let done: Bool
    /// Its place in the day is held in the calendar.
    let held: Bool

    var id: String { "\(kind.rawValue):\(itemId)" }

    private enum Key: String, CodingKey { case kind, id, title, detail, minutes, at, done, held }

    init(from decoder: Decoder) throws {
        let item = try decoder.container(keyedBy: Key.self)
        kind = item.word(.kind, or: .other)
        itemId = try item.decode(String.self, forKey: .id)
        title = item.maybe(.title) ?? ""
        detail = item.maybe(.detail)
        minutes = item.maybe(.minutes)
        at = item.maybe(.at)
        done = item.flag(.done)
        held = item.flag(.held)
    }
}

/// The coach's line on the home screen.
struct CoachRow: Decodable, Hashable {
    let name: String
    let sessionId: String?
    let ring: CoachRing
    let next: CoachItem?
    let cards: Int

    private enum Key: String, CodingKey { case name, sessionId, ring, next, cards }

    init(from decoder: Decoder) throws {
        let coach = try decoder.container(keyedBy: Key.self)
        name = coach.maybe(.name) ?? ""
        sessionId = coach.maybe(.sessionId)
        ring = coach.maybe(.ring) ?? CoachRing(done: 0, total: 0)
        next = coach.maybe(.next)
        cards = coach.maybe(.cards) ?? 0
    }
}

struct CoachDay: Decodable, Hashable {
    let name: String
    let sessionId: String?
    let date: String?
    let ring: CoachRing
    let today: [CoachItem]
    let overdue: Int
    let cards: [CoachCard]

    private enum Key: String, CodingKey { case name, sessionId, date, ring, today, overdue, cards }

    init(from decoder: Decoder) throws {
        let day = try decoder.container(keyedBy: Key.self)
        name = day.maybe(.name) ?? ""
        sessionId = day.maybe(.sessionId)
        date = day.maybe(.date)
        ring = day.maybe(.ring) ?? CoachRing(done: 0, total: 0)
        today = day.list(.today)
        overdue = day.maybe(.overdue) ?? 0
        cards = day.list(.cards)
    }
}

struct CoachPage: Decodable {
    let same: Bool
    let tag: String?
    let day: CoachDay?

    private enum Key: String, CodingKey { case same, tag, day }

    init(from decoder: Decoder) throws {
        let page = try decoder.container(keyedBy: Key.self)
        same = page.flag(.same)
        tag = page.maybe(.tag)
        day = same ? page.maybe(.day) : try page.decode(CoachDay.self, forKey: .day)
    }
}

// MARK: Overview

/// What this watch may do here; the server enforces it.
struct Abilities: Decodable, Hashable {
    let message: Bool
    let create: Bool
    let respond: Bool
    let control: Bool
    let dictate: Bool

    static let all = Abilities(message: true, create: true, respond: true, control: true, dictate: true)
}

struct Overview: Decodable {
    let same: Bool
    let tag: String?
    let server: String?
    let projects: [ProjectRow]
    let chats: [ChatRow]
    let can: Abilities
    let needs: [Need]
    /// Absent: this server has no agents page for the watch.
    let agents: [AgentRow]?
    /// Absent: the person has no coach.
    let coach: CoachRow?
    let now: Double?

    private enum Key: String, CodingKey { case same, tag, server, projects, chats, can, needs, agents, coach, now }

    init(from decoder: Decoder) throws {
        let overview = try decoder.container(keyedBy: Key.self)
        same = overview.flag(.same)
        tag = overview.maybe(.tag)
        server = overview.maybe(.server)
        projects = overview.list(.projects)
        if !same && !overview.contains(.chats) {
            throw DecodingError.keyNotFound(Key.chats, .init(codingPath: decoder.codingPath, debugDescription: "no chats"))
        }
        chats = overview.list(.chats)
        can = overview.maybe(.can) ?? .all
        needs = overview.list(.needs)
        agents = overview.contains(.agents) ? overview.list(.agents) : nil
        coach = overview.maybe(.coach)
        now = overview.maybe(.now)
    }
}

// MARK: Actions

struct SayBody: Encodable {
    var projectId: String?
    let text: String
    /// Makes a repeated send (a retry after a lost answer) land once.
    let key: String
    var timeZone: String?
}

struct RequestBody: Encodable {
    let id: String
    /// `once` approves this one action, `reject` refuses it.
    let reply: String
    var seen: String?
}

enum QuestionAnswer: Encodable, Equatable {
    case one(String)
    case many([String])

    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .one(let text): try value.encode(text)
        case .many(let texts): try value.encode(texts)
        }
    }
}

struct QuestionBody: Encodable {
    let id: String
    var answers: [String: QuestionAnswer]?
    var dismiss: Bool?
}

struct SettleBody: Encodable {
    let runId: String
    let index: Int
    var answer: String?
    var options: [String]?
    var text: String?
    let key: String
}

struct ActBody: Encodable { let card: String; let action: String }
struct MarkBody: Encodable { let kind: String; let id: String; let done: Bool }
struct EnabledBody: Encodable { let on: Bool }
struct ReadBody: Encodable { let seq: Int }
struct WakeBody: Encodable { let key: String }
struct ClaimBody: Encodable { let code: String; let name: String }
struct ReleaseBody: Encodable { let token: String }
struct NoBody: Encodable {}

struct Created: Decodable {
    let id: String
    /// The words were taken, but the turn could not start.
    let failed: Bool?
}

struct Done: Decodable {
    let ok: Bool?
    let stopped: Bool?
}

struct Acted: Decodable {
    let status: String
    let message: String?
}

struct Claimed: Decodable { let token: String }
struct Transcript: Decodable { let text: String }
struct Refusal: Decodable { let error: String? }

/// The person's own inbox row of a notification: what it is about.
struct Notice: Decodable {
    struct Origin: Decodable {
        let source: String?
        let label: String?
    }

    let sessionId: String?
    let origin: Origin?
}
