import Foundation

/// What the person can do from the wrist, one call each. The server checks
/// every one of them again.
extension WatchLink {
    private static func chat(_ id: String) -> String { "/api/watch/chats/\(WatchCall.escape(id))" }
    private static func agent(_ id: String) -> String { "/api/watch/agents/\(WatchCall.escape(id))" }

    // MARK: Chats

    func chatPage(_ id: String, since: Int, tag: String?, hold: Int) async throws -> ChatPage {
        var query: [(String, String)] = []
        if since > 0 { query.append(("since", String(since))) }
        if let tag { query.append(("tag", tag)) }
        return try await get(Self.chat(id), query, hold: hold)
    }

    func chatPage(_ id: String, before seq: Int) async throws -> ChatPage {
        try await get(Self.chat(id), [("before", String(seq))])
    }

    func whole(_ id: String, _ seq: Int, from block: Int) async throws -> WholeText {
        try await get("\(Self.chat(id))/messages/\(seq)", block > 0 ? [("from", String(block))] : [])
    }

    func send(_ text: String, to chat: String, key: String) async throws {
        let _: Done = try await post("\(Self.chat(chat))/messages", SayBody(text: text, key: key))
    }

    func start(in project: String, _ text: String, key: String) async throws -> String {
        let created: Created = try await post("/api/watch/chats", SayBody(projectId: project, text: text, key: key), timeout: 25)
        return created.id
    }

    func stop(_ chat: String) async throws { let _: Done = try await post("\(Self.chat(chat))/stop", NoBody()) }
    func resume(_ chat: String) async throws { let _: Done = try await post("\(Self.chat(chat))/continue", NoBody()) }
    func archive(_ chat: String) async throws { let _: Done = try await post("\(Self.chat(chat))/archive", NoBody()) }
    func read(_ chat: String, upTo seq: Int) async throws { let _: Done = try await post("\(Self.chat(chat))/read", ReadBody(seq: seq)) }

    // MARK: What waits for the person

    func allow(_ request: Request, in chat: String) async throws {
        let body = RequestBody(id: request.id, reply: "once", seen: request.seen)
        let _: Done = try await post("\(Self.chat(request.chatId ?? chat))/request", body)
    }

    func deny(_ request: Request, in chat: String) async throws {
        let path = Self.chat(request.chatId ?? chat)
        if request.kind == .permission {
            let _: Done = try await post("\(path)/request", RequestBody(id: request.id, reply: "reject"))
        } else {
            let _: Done = try await post("\(path)/question", QuestionBody(id: request.id, dismiss: true))
        }
    }

    func reply(_ request: Request, in chat: String, _ answers: [String: QuestionAnswer]) async throws {
        let _: Done = try await post("\(Self.chat(request.chatId ?? chat))/question", QuestionBody(id: request.id, answers: answers))
    }

    func settle(_ need: AgentNeed, run: String, of agent: String, yes: Bool? = nil, options: [String] = [], text: String? = nil, key: String) async throws {
        let body = SettleBody(
            runId: run, index: need.index, answer: yes.map { $0 ? "yes" : "no" },
            options: options.isEmpty ? nil : options, text: text, key: key
        )
        let _: Done = try await post("\(Self.agent(agent))/settle", body)
    }

    func act(_ card: CoachCard, _ action: CoachCard.Action) async throws -> Acted {
        try await post("/api/watch/coach/act", ActBody(card: card.id, action: action.id))
    }

    // MARK: Agents

    func agentPage(_ id: String, tag: String?, hold: Int) async throws -> AgentPage {
        try await get(Self.agent(id), tag.map { [("tag", $0)] } ?? [], hold: hold)
    }

    func agentPage(_ id: String, before run: String) async throws -> AgentPage {
        try await get(Self.agent(id), [("before", run)])
    }

    func report(_ id: String, _ run: String, from block: Int) async throws -> WholeText {
        try await get("\(Self.agent(id))/reports/\(WatchCall.escape(run))", block > 0 ? [("from", String(block))] : [])
    }

    func say(_ text: String, to agent: String, key: String) async throws {
        let _: Done = try await post("\(Self.agent(agent))/say", SayBody(text: text, key: key), timeout: 25)
    }

    func wake(_ agent: String, key: String) async throws { let _: Done = try await post("\(Self.agent(agent))/say", WakeBody(key: key), timeout: 25) }
    func stop(agent: String) async throws { let _: Done = try await post("\(Self.agent(agent))/stop", NoBody()) }
    func enable(agent: String, _ on: Bool) async throws { let _: Done = try await post("\(Self.agent(agent))/enabled", EnabledBody(on: on)) }
    func seen(agent: String) async throws { let _: Done = try await post("\(Self.agent(agent))/seen", NoBody()) }

    // MARK: Coach

    func coachPage(tag: String?, hold: Int) async throws -> CoachPage {
        try await get("/api/watch/coach", tag.map { [("tag", $0)] } ?? [], hold: hold)
    }

    /// Returns the coach's chat.
    func tellCoach(_ text: String, key: String) async throws -> String {
        let body = SayBody(text: text, key: key, timeZone: TimeZone.current.identifier)
        let created: Created = try await post("/api/watch/coach/say", body, timeout: 25)
        return created.id
    }

    func mark(_ item: CoachItem, done: Bool) async throws {
        let _: Done = try await post("/api/watch/coach/mark", MarkBody(kind: item.kind.rawValue, id: item.itemId, done: done))
    }

    // MARK: Notifications

    /// What a tapped notification is about. Its payload carries only an opaque
    /// id; the server resolves it from the person's own inbox.
    func notice(_ id: String) async throws -> Notice {
        guard UUID(uuidString: id) != nil else { throw Trouble.invalid }
        return try await get("/api/notifications/\(id.lowercased())")
    }
}
