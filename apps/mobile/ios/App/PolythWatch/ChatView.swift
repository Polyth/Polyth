import SwiftUI

/// One chat. It opens at the beginning of the newest answer, because that is
/// what one raises the wrist for; a new answer comes into view the same way
/// and then stays where it is.
struct ChatView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let model: ChatModel

    @State private var placed = false
    @State private var more = false
    @State private var stopping = false
    @State private var sight = Sight()

    /// Whether the end of the chat is on the screen. Not observed: it changes
    /// with every scrolled point.
    private final class Sight {
        var atEnd = true
        /// The answer that came into view while it was still short: its first
        /// line goes to the top as soon as there is enough below it.
        var follows: String?
    }

    private static let asks = "asks"
    private static let end = "end"

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                if model.loaded || !letters.isEmpty {
                    page(proxy).opacity(placed ? 1 : 0)
                } else if let trouble = model.trouble, !app.connecting {
                    TroublePage(trouble: trouble) { app.link.nudge.raise() }
                } else {
                    Loading()
                }
            }
            .coordinateSpace(name: "chat")
            .onChange(of: model.loaded || !letters.isEmpty, initial: true) { _, there in
                guard there, !placed else { return }
                rest(proxy, animated: false)
                Task {
                    // Once more when everything has its size.
                    try? await Task.sleep(nanoseconds: 60_000_000)
                    rest(proxy, animated: false)
                    withAnimation(.easeOut(duration: 0.15)) { placed = true }
                }
            }
            .onChange(of: model.messages.last?.id) { _, _ in
                readAloud()
                guard placed, sight.atEnd else { return }
                rest(proxy, animated: true)
                sight.follows = model.messages.last.flatMap { $0.live ? $0.id : nil }
            }
            .onChange(of: model.messages.last) { _, last in
                guard let last, last.id == sight.follows else { return }
                rest(proxy, animated: true)
                if !last.live || last.blocks.reduce(0, { $0 + $1.text.count }) > 260 { sight.follows = nil }
            }
            .onChange(of: model.messages.last?.live) { before, now in
                if before == true, now == false { readAloud() }
            }
            .onChange(of: letters.count) { before, now in
                if now > before { withAnimation { proxy.scrollTo(Self.end, anchor: .bottom) } }
            }
            .onChange(of: requests.count) { before, now in
                if now > before, placed { rest(proxy, animated: true) }
            }
        }
        .pageStyle(requests.isEmpty ? Theme.accent : Theme.amber)
        .navigationTitle(model.chat?.title ?? "")
        .bottomBar { if requests.isEmpty { bar(floats: true) } }
        .confirmationDialog(model.chat?.title ?? "", isPresented: $more) { actions }
        .confirmationDialog(tr("Stop the work?"), isPresented: $stopping, titleVisibility: .visible) {
            Button(tr("Stop"), role: .destructive) { model.stop() }
            Button(tr("Cancel"), role: .cancel) {}
        }
        .task(id: app.awake) { if app.awake { await model.follow() } }
        .onDisappear { app.speaker.stop() }
    }

    private func page(_ proxy: ScrollViewProxy) -> some View {
        VStack(alignment: .leading, spacing: 11) {
            if model.thread.older { earlier(proxy) }
            ForEach(model.messages) { message in
                MessageView(message: message, chat: model.id).equatable().id(message.id)
            }
            if model.loaded, model.messages.isEmpty, letters.isEmpty {
                EmptyNote(symbol: "bubble.left", title: tr("Nothing was said here yet"))
            }
            ForEach(letters) { LetterLine(letter: $0) }
            ForEach(model.queued) { QueuedLine(queued: $0) }
            if model.working, requests.isEmpty { working }
            if !requests.isEmpty {
                VStack(spacing: 11) {
                    ForEach(requests) { RequestAsk(request: $0, chat: model.id).card(Theme.amber) }
                    bar(floats: false)
                }
                .id(Self.asks)
            }
            if !model.working, requests.isEmpty { after }
            if let trouble = model.trouble, model.loaded, !app.connecting { TroubleLine(trouble: trouble) }
            Color.clear.frame(height: 1).id(Self.end)
                .background {
                    GeometryReader { place in
                        Color.clear.onChange(of: place.frame(in: .named("chat")).minY, initial: true) { _, y in
                            sight.atEnd = y < 420
                        }
                    }
                }
        }
        .padding(.horizontal, 4)
    }

    private func bar(floats: Bool) -> some View {
        TalkBar(to: app.home.can.message ? .chat(id: model.id, title: model.chat?.title ?? "") : nil, floats: floats) {
            Button { more = true } label: { BarIcon(symbol: "ellipsis") }
                .accessibilityLabel(tr("More"))
        }
    }

    private var requests: [Request] { model.requests.filter { app.desk.isOpen($0.key) } }

    private var letters: [Outbox.Letter] {
        app.outbox.letters(in: model.id, isCoach: app.home.coach?.sessionId == model.id)
    }

    /// Where the page rests: at the beginning of what waits for the person or
    /// of the newest answer, else at the end.
    private func rest(_ proxy: ScrollViewProxy, animated: Bool) {
        var place: (id: String, anchor: UnitPoint) = (Self.end, .bottom)
        if !requests.isEmpty {
            place = (Self.asks, .top)
        } else if letters.isEmpty, let last = model.messages.last, last.role == .assistant {
            place = (last.id, .top)
        }
        withAnimation(animated ? .easeInOut(duration: 0.35) : nil) { proxy.scrollTo(place.id, anchor: place.anchor) }
    }

    private func earlier(_ proxy: ScrollViewProxy) -> some View {
        Button {
            let first = model.messages.first?.id
            Task {
                await model.loadOlder()
                // The words one was reading stay in place.
                if let first { proxy.scrollTo(first, anchor: .top) }
            }
        } label: {
            if model.loadingOlder { ProgressView().frame(height: 20) } else { Label(tr("Earlier"), systemImage: "arrow.up") }
        }
        .buttonStyle(.pill())
        .disabled(model.loadingOlder)
    }

    /// What the agent does right now, with a way to stop it.
    private var working: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    WorkingDot()
                    Text(model.stopping ? tr("Stopping…") : model.activity.map(\.words) ?? tr("Working"))
                        .font(.system(.footnote, design: .rounded, weight: .semibold))
                        .foregroundStyle(Theme.cyan)
                        .oneLine()
                    Spacer(minLength: 0)
                    Elapsed(since: model.activity?.since ?? model.chat?.since).font(.caption2).foregroundStyle(.secondary)
                }
                if let text = model.activity?.text, !model.stopping {
                    Text(text).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            if app.home.can.control, !model.stopping {
                Button { stopping = true } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 12, weight: .bold))
                        .frame(width: 32, height: 32)
                        .background(Circle().fill(.white.opacity(0.15)))
                }
                .buttonStyle(.touch)
                .accessibilityLabel(tr("Stop"))
            }
        }
        .card(inset: 9)
    }

    /// Below a finished answer: what went wrong, or what one may say next.
    @ViewBuilder
    private var after: some View {
        if let chat = model.chat, chat.state == .error || chat.paused {
            VStack(alignment: .leading, spacing: 8) {
                Label(chat.paused ? tr("Paused") : tr("Stopped after an error"), systemImage: chat.paused ? "pause.fill" : "exclamationmark.triangle.fill")
                    .font(.footnote)
                    .foregroundStyle(chat.paused ? .secondary : Theme.red)
                if app.home.can.control {
                    Button(tr("Continue")) { model.resume() }.buttonStyle(.pill(.filled(Theme.accent)))
                }
            }
            .card()
        }
        if letters.isEmpty, app.home.can.message {
            if let replies = model.replies {
                VStack(alignment: .leading, spacing: 6) {
                    if let title = replies.title { SectionTitle(text: title) }
                    ForEach(replies.options, id: \.self) { option in
                        Button { model.send(option.send) } label: { OptionWords(title: option.label, detail: option.detail) }
                            .buttonStyle(.pill(leading: true))
                    }
                }
            } else if let suggestion = model.suggestion {
                // Not sent at a touch: it opens where it can be read and changed.
                Button { app.talk(to: .chat(id: model.id, title: model.chat?.title ?? ""), words: suggestion) } label: {
                    Label(suggestion, systemImage: "lightbulb").lineLimit(3)
                }
                .buttonStyle(.pill(leading: true))
            }
        }
    }

    @ViewBuilder
    private var actions: some View {
        if let answer = model.lastAnswer {
            Button(app.speaker.reading == answer.id ? tr("Stop reading") : tr("Read aloud")) {
                app.speaker.toggle(answer.id, answer.blocks.spoken)
            }
        }
        if model.working, app.home.can.control {
            Button(tr("Stop the work"), role: .destructive) { model.stop() }
        }
        if app.home.can.control, let chat = model.chat, !model.working {
            Button(tr("Archive")) {
                app.home.archive(chat)
                dismiss()
            }
        }
        Button(tr("Cancel"), role: .cancel) {}
    }

    /// The answer to spoken words is spoken too, when the person wants that.
    private func readAloud() {
        guard app.preferences.readsAnswers, app.spoke, let answer = model.messages.last, answer.role == .assistant, !answer.live, !answer.aside else { return }
        app.speaker.read(answer.id, answer.blocks.spoken)
    }
}

extension Activity {
    var words: String {
        switch kind {
        case .starting: return tr("Starting")
        case .thinking: return tr("Thinking")
        case .writing: return tr("Writing")
        case .tool: return tool.map { $0.prefix(1).uppercased() + $0.dropFirst() } ?? tr("Working")
        }
    }
}

/// Words that started a chat, until the server says which one it is.
struct SentView: View {
    @Environment(AppModel.self) private var app
    let id: String
    @State private var chat: String?

    var body: some View {
        Group {
            if let chat {
                ChatView(model: app.chat(chat))
            } else {
                ScrollView {
                    VStack(spacing: 10) {
                        if let letter = app.outbox.letter(id) {
                            LetterLine(letter: letter)
                            if letter.state == .sending { Loading(words: tr("Starting a chat…")) }
                        } else {
                            EmptyNote(symbol: "bubble.left", title: Trouble.missing.title)
                        }
                    }
                    .padding(.horizontal, 4)
                }
                .pageStyle(Theme.accent)
            }
        }
        .onChange(of: app.outbox.letter(id)?.chat, initial: true) { _, found in
            if let found { chat = found }
        }
    }
}
