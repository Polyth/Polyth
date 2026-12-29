import SwiftUI

/// Something that waits for the person, on the home page: who asks, what, and
/// the answers right on the card.
struct NeedCard: View {
    @Environment(AppModel.self) private var app
    let need: Need

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                if let page { app.navigator.show(page) }
            } label: {
                HStack(spacing: 6) {
                    sign
                    Text(need.name.isEmpty ? tr("Coach") : need.name)
                        .font(.system(.footnote, design: .rounded, weight: .semibold))
                        .lineLimit(1)
                    Spacer(minLength: 2)
                    Ago(at: need.at)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.touch)
            .accessibilityHint(tr("Opens the page"))
            asked
        }
        .card(Theme.amber)
    }

    @ViewBuilder
    private var asked: some View {
        if let request = need.request {
            RequestAsk(request: request, chat: need.chatId ?? request.chatId ?? "")
        } else if let ask = need.need, let agent = need.agentId {
            AgentAsk(need: ask, run: ask.runId ?? "", agent: agent)
        } else if let card = need.card {
            CoachAsk(card: card)
        }
    }

    @ViewBuilder
    private var sign: some View {
        if let agent = app.home.agents.first(where: { $0.id == need.agentId }) {
            AgentBadge(agent: agent, size: 22)
        } else {
            Image(systemName: need.from == .coach ? "sparkles" : need.from == .agent ? "cpu.fill" : "bubble.left.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Theme.amber)
        }
    }

    private var page: Route? {
        switch need.from {
        case .coach: return .coach
        case .agent: return need.agentId.map(Route.agent)
        case .chat: return (need.chatId ?? need.request?.chatId).map(Route.chat)
        }
    }
}

extension Need {
    /// What it is about, in one line.
    var words: String {
        if let request { return request.title }
        if let need { return Inline.plain(need.text) }
        if let card { return card.title.isEmpty ? card.body : card.title }
        return ""
    }
}

/// Why the last answer did not go through.
struct AskTrouble: View {
    @Environment(AppModel.self) private var app
    let key: String

    var body: some View {
        if let trouble = app.desk.failed[key] {
            Label(trouble.title, systemImage: trouble.symbol)
                .font(.caption2)
                .foregroundStyle(Theme.red)
        }
    }
}

/// An answer in the person's own words: spoken where the server writes speech
/// down, typed elsewhere.
struct OwnWords: View {
    @Environment(AppModel.self) private var app
    /// The only way to answer, so it stands out.
    let filled: Bool
    let use: (String) -> Void
    @State private var speaking = false

    var body: some View {
        if app.home.can.dictate {
            Button(tr("In your own words")) { speaking = true }
                .buttonStyle(style)
                .fullScreenCover(isPresented: $speaking) {
                    VoiceStage(title: tr("Your answer"), send: tr("Send"), link: app.link) { words, _ in
                        speaking = false
                        use(words)
                    } close: {
                        speaking = false
                    }
                }
        } else {
            TextFieldLink(prompt: Text(tr("Your answer"))) {
                Text(tr("In your own words"))
            } onSubmit: { words in
                use(words)
            }
            .buttonStyle(style)
        }
    }

    private var style: PillStyle { .pill(filled ? .filled(Theme.accent) : .quiet) }
}

/// Text that opens in place when there is more of it.
struct FoldedText: View {
    let text: String
    var code = false
    var limit = 220
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(open || !long ? text : "\(text.prefix(limit))…")
                .font(code ? .system(size: 12, design: .monospaced) : .footnote)
                .foregroundStyle(code ? Color.white.opacity(0.9) : Color.secondary)
            if long {
                Button(open ? tr("Show less") : tr("Show all")) { open.toggle() }
                    .buttonStyle(.touch)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.sky)
                    .frame(minHeight: 28)
            }
        }
    }

    private var long: Bool { text.count > limit + 40 }
}

// MARK: A request of a chat

struct RequestAsk: View {
    @Environment(AppModel.self) private var app
    let request: Request
    let chat: String
    @State private var reading = false
    @State private var answering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !title.isEmpty {
                Text(title)
                    .font(.system(.callout, design: .rounded, weight: .semibold))
                    .lineLimit(6)
            }
            if let detail = request.detail, !detail.isEmpty {
                FoldedText(text: detail, code: request.kind == .permission)
            }
            ForEach(request.warnings, id: \.self) { warning in
                Label(warning, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption2)
                    .foregroundStyle(Theme.amber)
            }
            answers
            AskTrouble(key: request.key)
        }
        .disabled(app.desk.isBusy(request.key))
        .opacity(app.desk.isBusy(request.key) ? 0.6 : 1)
        .sheet(isPresented: $reading) { RequestPage(request: request, chat: chat) }
        .sheet(isPresented: $answering) { QuestionPage(request: request, chat: chat) }
        #if DEBUG
        .onAppear {
            reading = WatchDemo.screen == "risky"
            answering = WatchDemo.screen == "form"
        }
        #endif
    }

    private var title: String {
        guard request.kind == .question, let first = request.questions.first else { return request.title }
        return first.text.isEmpty ? request.title : first.text
    }

    @ViewBuilder
    private var answers: some View {
        if !app.home.can.respond {
            Text(Trouble.forbidden.advice).font(.caption2).foregroundStyle(.secondary)
        } else if request.kind == .permission {
            permission
        } else if request.kind == .question, request.elsewhere == nil, !request.questions.isEmpty {
            question
        } else {
            onAnotherScreen
        }
    }

    @ViewBuilder
    private var permission: some View {
        if request.elsewhere != nil {
            onAnotherScreen
        } else {
            HStack(spacing: 6) {
                Button(tr("Deny")) { app.desk.deny(request, in: chat) }
                    .buttonStyle(.pill(.danger))
                switch request.allow {
                case .tap:
                    Button(tr("Allow")) { app.desk.allow(request, in: chat) }
                        .buttonStyle(.pill(.filled(Theme.accent)))
                case .confirm:
                    Button(tr("Review")) { reading = true }
                        .buttonStyle(.pill(.filled(Theme.amber)))
                case nil:
                    // The card shows only its beginning; its chat has all of it.
                    Button(tr("Read all")) { app.navigator.show(.chat(request.chatId ?? chat)) }
                        .buttonStyle(.pill())
                }
            }
            .oneLine()
        }
    }

    /// One plain question is answered on the card, a form on a page of its own.
    @ViewBuilder
    private var question: some View {
        if let quick = request.quick {
            VStack(spacing: 6) {
                ForEach(quick.options) { option in
                    Button {
                        app.desk.reply(request, in: chat, [quick.id: .one(option.value)])
                    } label: {
                        OptionWords(title: option.label, detail: option.detail)
                    }
                    .buttonStyle(.pill(leading: true))
                }
                if quick.other || quick.options.isEmpty {
                    OwnWords(filled: quick.options.isEmpty) { words in
                        app.desk.reply(request, in: chat, [quick.id: .one(words)])
                    }
                }
            }
        } else {
            Button(tr("Answer")) { answering = true }
                .buttonStyle(.pill(.filled(Theme.accent)))
        }
    }

    @ViewBuilder
    private var onAnotherScreen: some View {
        Label(request.elsewhereWords, systemImage: "iphone")
            .font(.caption2)
            .foregroundStyle(.secondary)
        if request.kind == .permission {
            Button(tr("Deny")) { app.desk.deny(request, in: chat) }
                .buttonStyle(.pill(.danger))
        }
    }
}

struct OptionWords: View {
    let title: String
    var detail: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(Inline.text(title))
            if let detail, !detail.isEmpty {
                Text(Inline.text(detail)).font(.caption2).foregroundStyle(.secondary)
            }
        }
    }
}

extension Request {
    /// The one question a card can hold: a few options, one pick.
    var quick: Question? {
        guard questions.count == 1, let only = questions.first, only.kind != .multi, only.options.count <= 5 else { return nil }
        return only
    }

    /// Why it is risky.
    var warnings: [String] { reasons.compactMap(Self.words(for:)) }

    var elsewhereWords: String {
        switch elsewhere {
        case .outgoing: return tr("This goes out in your name. Read it whole and approve it on your iPhone or computer.")
        case .secret: return tr("Passwords and keys are entered only on your iPhone or computer.")
        case .scope: return tr("This can't be allowed just once. Decide on your iPhone or computer.")
        case .long, nil: return tr("Too long for the watch. Answer on your iPhone or computer.")
        }
    }

    private static func words(for reason: String) -> String? {
        switch reason {
        case "destructive-delete": return tr("Deletes files outside the workspace, the whole workspace, or Git data")
        case "discards-work": return tr("Discards uncommitted or untracked work")
        case "history-rewrite": return tr("Rewrites or deletes Git history on a remote")
        case "privilege-escalation": return tr("Runs with elevated privileges")
        case "system-change": return tr("Changes system, device, startup, or process state")
        case "remote-code": return tr("Downloads and runs code, or opens remote control")
        case "secret-access": return tr("Reads or changes secrets or credentials")
        case "data-upload": return tr("Sends local data to another host")
        case "remote-change": return tr("Publishes, deploys, or changes remote services")
        case "outside-workspace": return tr("Writes outside this session's workspace")
        case "database-destruction": return tr("Drops or wipes database data")
        case "destructive-tool": return tr("Uses a tool that deletes, revokes, publishes, or deploys")
        case "unreviewable": return tr("Its effect can't be checked automatically")
        case "infrastructure-destruction": return tr("Destroys containers' data, VMs, storage, clusters or cloud resources")
        case "outside-task": return tr("Outside the task")
        default: return nil
        }
    }
}

// MARK: What an agent needs

struct AgentAsk: View {
    @Environment(AppModel.self) private var app
    let need: AgentNeed
    let run: String
    let agent: String
    @State private var picked: Set<String> = []

    private var key: String { need.key(of: agent, run: run) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(Inline.text(need.text))
                .font(.system(.callout, design: .rounded, weight: .semibold))
            if let detail = need.detail, !detail.isEmpty {
                FoldedText(text: Inline.plain(detail))
            }
            if need.done || !app.desk.isOpen(key) {
                Label(tr("Done"), systemImage: "checkmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(Theme.green)
            } else if app.home.can.respond {
                answers
            }
            AskTrouble(key: key)
        }
        .disabled(app.desk.isBusy(key))
        .opacity(app.desk.isBusy(key) ? 0.6 : 1)
    }

    @ViewBuilder
    private var answers: some View {
        switch need.kind {
        case nil:
            Button(tr("Done")) { app.desk.settle(need, run: run, of: agent) }
                .buttonStyle(.pill())
        case .decision where need.options.isEmpty:
            HStack(spacing: 6) {
                Button(tr("Decline")) { app.desk.settle(need, run: run, of: agent, yes: false) }
                    .buttonStyle(.pill())
                Button(tr("Approve")) { app.desk.settle(need, run: run, of: agent, yes: true) }
                    .buttonStyle(.pill(.filled(Theme.accent)))
            }
            .oneLine()
        case .decision, .question:
            options
        }
    }

    private var options: some View {
        VStack(spacing: 6) {
            ForEach(need.options, id: \.self) { option in
                Button {
                    if need.many {
                        if picked.remove(option) == nil { picked.insert(option) }
                    } else {
                        app.desk.settle(need, run: run, of: agent, options: [option])
                    }
                } label: {
                    HStack(spacing: 7) {
                        if need.many { PickMark(on: picked.contains(option), many: true) }
                        Text(Inline.text(option))
                    }
                }
                .buttonStyle(.pill(leading: true))
            }
            if need.many {
                Button(tr("Send")) {
                    app.desk.settle(need, run: run, of: agent, options: need.options.filter(picked.contains))
                }
                .buttonStyle(.pill(.filled(Theme.accent)))
                .disabled(picked.isEmpty)
            }
            if need.kind == .question {
                OwnWords(filled: need.options.isEmpty) { words in
                    app.desk.settle(need, run: run, of: agent, text: words)
                }
            }
        }
    }
}

/// Picked or not: a dot for one of many, a tick for several.
struct PickMark: View {
    let on: Bool
    let many: Bool

    var body: some View {
        Image(systemName: on ? (many ? "checkmark.square.fill" : "largecircle.fill.circle") : (many ? "square" : "circle"))
            .foregroundStyle(on ? Theme.sky : .secondary)
            .accessibilityLabel(on ? tr("Picked") : tr("Not picked"))
    }
}

// MARK: A card of the coach

struct CoachAsk: View {
    @Environment(AppModel.self) private var app
    let card: CoachCard

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !card.title.isEmpty {
                Text(Inline.text(card.title)).font(.system(.callout, design: .rounded, weight: .semibold))
            }
            if !card.body.isEmpty { FoldedText(text: Inline.plain(card.body), limit: 280) }
            if let answered = card.answered {
                Label(answered, systemImage: "checkmark.circle.fill").font(.footnote).foregroundStyle(Theme.green)
            } else if app.home.can.respond, app.desk.isOpen(card.key) {
                VStack(spacing: 6) {
                    ForEach(Array(card.actions.enumerated()), id: \.element.id) { index, action in
                        Button(action.title) { app.desk.act(card, action) }
                            .buttonStyle(.pill(index == 0 ? .filled(Theme.accent) : .quiet))
                    }
                }
            }
            AskTrouble(key: card.key)
        }
        .disabled(app.desk.isBusy(card.key))
        .opacity(app.desk.isBusy(card.key) ? 0.6 : 1)
    }
}
