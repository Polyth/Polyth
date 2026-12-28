import SwiftUI

/// One agent: what it does now, what it needs and what it reported, newest
/// first.
struct AgentView: View {
    @Environment(AppModel.self) private var app
    let model: AgentModel

    @State private var more = false
    /// Older reports the person opened.
    @State private var opened: Set<String> = []

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if let agent = model.agent ?? row {
                        head(agent).id("top")
                        ForEach(requests) { request in
                            RequestAsk(request: request, chat: request.chatId ?? "").card(Theme.amber)
                        }
                        ForEach(app.outbox.letters(toAgent: model.id)) { LetterLine(letter: $0) }
                        ForEach(model.queued) { QueuedLine(queued: $0) }
                        if model.loaded { reports } else if model.trouble == nil || app.connecting { Loading() }
                    }
                    if let trouble = model.trouble, !app.connecting {
                        if model.loaded { TroubleLine(trouble: trouble) } else { TroublePage(trouble: trouble) { app.link.nudge.raise() } }
                    }
                }
                .padding(.horizontal, 4)
            }
            .onChange(of: app.outbox.letters(toAgent: model.id).count) { before, now in
                if now > before { withAnimation { proxy.scrollTo("top", anchor: .top) } }
            }
        }
        .pageStyle(requests.isEmpty ? Theme.violet : Theme.amber)
        .navigationTitle(tr("Agent"))
        .bottomBar { if !asks { bar(floats: true) } }
        .confirmationDialog((model.agent ?? row)?.name ?? "", isPresented: $more) { actions }
        .task(id: app.awake) { if app.awake { await model.follow() } }
        .onDisappear { app.speaker.stop() }
    }

    private var row: AgentRow? { app.home.agents.first { $0.id == model.id } }
    private var requests: [Request] { model.requests.filter { app.desk.isOpen($0.key) } }

    /// The newest report has a question to answer, or the agent a request.
    private var asks: Bool {
        if !requests.isEmpty { return true }
        guard let newest = model.reports.first else { return false }
        return newest.needs.contains { !$0.done && app.desk.isOpen($0.key(of: model.id, run: $0.runId ?? newest.runId)) }
    }

    private func bar(floats: Bool) -> some View {
        TalkBar(to: app.home.can.message ? .agent(id: model.id, name: (model.agent ?? row)?.name ?? "") : nil, floats: floats) {
            Button { more = true } label: { BarIcon(symbol: "ellipsis") }
                .accessibilityLabel(tr("More"))
        }
    }

    private func head(_ agent: AgentRow) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 9) {
                AgentBadge(agent: agent, size: 38)
                VStack(alignment: .leading, spacing: 2) {
                    Text(agent.name)
                        .font(.system(.headline, design: .rounded))
                        .lineLimit(3)
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        if agent.phase == .working { WorkingDot() }
                        Text(line(agent)).foregroundStyle(agent.tint).lineLimit(3)
                    }
                    .font(.footnote)
                    if agent.phase == .working {
                        Elapsed(since: agent.since).font(.caption2).foregroundStyle(.secondary)
                    }
                }
            }
            if model.loaded, model.reports.isEmpty, let about = agent.description, !about.isEmpty {
                Text(Inline.text(about)).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 4)
        .padding(.bottom, 2)
    }

    /// The headline is right below, so here it says the state alone.
    private func line(_ agent: AgentRow) -> String {
        switch agent.phase {
        case .unread: return tr("New report")
        case .idle: return agent.nextWake.map { tr("Wakes at %@", Moments.at($0)) } ?? tr("At rest")
        default: return agent.state
        }
    }

    @ViewBuilder
    private var reports: some View {
        if model.reports.isEmpty {
            EmptyNote(symbol: "tray", title: tr("No reports yet"), detail: tr("Say what it should do, or start it now."))
            if asks { bar(floats: false) }
        }
        ForEach(Array(model.reports.enumerated()), id: \.element.id) { index, report in
            ReportView(report: report, agent: model.id, open: index == 0 || report.unread || opened.contains(report.id)) {
                if opened.remove(report.id) == nil { opened.insert(report.id) }
            }
            if index == 0, asks { bar(floats: false) }
        }
        if model.older {
            Button { Task { await model.loadOlder() } } label: {
                if model.loadingOlder { ProgressView().frame(height: 20) } else { Label(tr("Earlier"), systemImage: "arrow.down") }
            }
            .buttonStyle(.pill())
            .disabled(model.loadingOlder)
        }
    }

    @ViewBuilder
    private var actions: some View {
        if let report = model.reports.first(where: { !$0.blocks.isEmpty }) {
            Button(app.speaker.reading == report.id ? tr("Stop reading") : tr("Read aloud")) {
                app.speaker.toggle(report.id, report.blocks.spoken)
            }
        }
        if app.home.can.control {
            if model.working {
                Button(tr("Stop the work"), role: .destructive) { model.stop() }
            } else {
                Button(tr("Start now")) { model.wake() }
            }
            Button(model.paused ? tr("Turn on") : tr("Pause")) { model.enable(model.paused) }
        }
        Button(tr("Cancel"), role: .cancel) {}
    }
}

/// One wake of the agent: what it was told, what it found, what it needs.
private struct ReportView: View {
    @Environment(AppModel.self) private var app
    let report: AgentReport
    let agent: String
    let open: Bool
    let toggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(action: toggle) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 5) {
                        if working { WorkingDot() } else { Circle().fill(sign).frame(width: 7, height: 7) }
                        Ago(at: report.at)
                        if report.unread { Text(tr("New")).foregroundStyle(Theme.sky).fontWeight(.semibold) }
                        Spacer(minLength: 0)
                        if !open { Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold)) }
                    }
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    if let headline {
                        Text(Inline.text(headline))
                            .font(.system(.callout, design: .rounded, weight: .semibold))
                            .lineLimit(open ? nil : 2)
                            .multilineTextAlignment(.leading)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.touch)
            if open {
                ForEach(Array(report.said.enumerated()), id: \.offset) { _, words in Bubble(text: words) }
                if let problem = report.problem {
                    Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Theme.red)
                }
                if !report.blocks.isEmpty { BlocksView(blocks: report.blocks).equatable() }
                ForEach(report.needs) { need in
                    AgentAsk(need: need, run: need.runId ?? report.runId, agent: agent).card(need.done ? nil : Theme.amber)
                }
                if report.cut {
                    NavigationLink(value: Route.report(agent: agent, run: report.runId)) {
                        Label(tr("Read all"), systemImage: "text.alignleft")
                    }
                    .buttonStyle(.pill())
                }
                if let chat = report.sessionId {
                    NavigationLink(value: Route.chat(chat)) {
                        Label(tr("Open its chat"), systemImage: "bubble.left.and.text.bubble.right")
                    }
                    .buttonStyle(.pill())
                }
            }
        }
        .card(report.unread ? Theme.accent : nil)
    }

    private var working: Bool { report.status == "running" || report.activity != nil }

    private var headline: String? {
        if working { return report.activity ?? tr("Working") }
        return report.headline ?? (report.blocks.isEmpty && report.problem == nil ? tr("Nothing to report") : nil)
    }

    private var sign: Color {
        if report.problem != nil { return Theme.red }
        switch report.signal {
        case "alert": return Theme.red
        case "update": return Theme.green
        default: return .secondary
        }
    }
}
