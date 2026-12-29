import SwiftUI

/// The first page: what waits for the person, the day with the coach, what is
/// being worked on, then the rest.
struct HomeView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let home = app.home
        let asks = !home.needs.isEmpty || !home.waitingChats.isEmpty
        ScrollView {
            VStack(spacing: 8) {
                if home.overview != nil {
                    stale
                    ForEach(app.desk.replies.sorted { $0.key < $1.key }, id: \.key) { card, words in
                        CoachReply(words: words) { app.desk.forget(card) }
                    }
                    ForEach(home.needs) { NeedCard(need: $0) }
                    ForEach(home.waitingChats) { chat in
                        NavigationLink(value: Route.chat(chat.id)) { ChatLine(chat: chat).card(Theme.amber) }
                            .buttonStyle(.touch)
                    }
                    if asks { bar(floats: false).padding(.vertical, 2) } else { Calm() }
                    if let coach = home.coach { CoachTile(coach: coach) }
                    letters
                    working
                    tiles
                    recent
                } else {
                    FirstLook()
                }
            }
            .padding(.horizontal, 4)
        }
        .pageStyle(asks ? Theme.amber : Theme.accent)
        .navigationTitle("Polyth")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                NavigationLink(value: Route.settings) { Image(systemName: "gearshape.fill").foregroundStyle(.white) }
                    .tint(Theme.quiet)
                    .accessibilityLabel(tr("Settings"))
            }
        }
        .bottomBar { if home.overview != nil, !asks { bar(floats: true) } }
    }

    private func bar(floats: Bool) -> some View {
        TalkBar(to: app.home.can.message ? app.listener : nil, floats: floats) {
            if app.home.can.create, !app.home.projects.isEmpty {
                Button { app.navigator.show(.newChat) } label: { BarIcon(symbol: "square.and.pencil") }
                    .accessibilityLabel(tr("New chat"))
            } else {
                Color.clear.frame(width: 40, height: 40)
            }
        }
    }

    /// Only when what is shown is not from now.
    @ViewBuilder
    private var stale: some View {
        let home = app.home
        if home.trouble == nil, let loadedAt = home.loadedAt, loadedAt > app.awakeAt.addingTimeInterval(-90) {
            EmptyView()
        } else if app.connecting {
            HStack(spacing: 6) {
                ProgressView().scaleEffect(0.6).frame(width: 18, height: 16)
                Text(tr("Connecting…"))
                Spacer(minLength: 0)
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 8)
        } else if let trouble = home.trouble {
            NavigationLink(value: Route.settings) {
                TroubleLine(trouble: trouble, detail: home.loadedAt.map { tr("As of %@", Moments.at($0.timeIntervalSince1970 * 1000)) })
            }
            .buttonStyle(.touch)
        }
    }

    /// Words that are still on the watch.
    @ViewBuilder
    private var letters: some View {
        let waiting = app.outbox.undelivered.filter { $0.state != .sending }
        ForEach(waiting) { letter in
            LetterLine(letter: letter)
        }
    }

    @ViewBuilder
    private var working: some View {
        let agents = app.home.workingAgents, chats = app.home.workingChats
        if !agents.isEmpty || !chats.isEmpty {
            SectionTitle(text: tr("Working now"))
            ForEach(agents) { agent in
                NavigationLink(value: Route.agent(agent.id)) {
                    BusyLine(title: agent.name, detail: agent.activity, since: agent.since) { AgentBadge(agent: agent, size: 26) }
                }
                .buttonStyle(.touch)
            }
            ForEach(chats.prefix(4)) { chat in
                NavigationLink(value: Route.chat(chat.id)) {
                    BusyLine(title: chat.title, detail: chat.projectName, since: chat.since) { WorkingDot().frame(width: 14) }
                }
                .buttonStyle(.touch)
            }
        }
    }

    private var tiles: some View {
        HStack(spacing: 8) {
            if app.home.overview?.agents != nil {
                NavigationLink(value: Route.agents) {
                    Tile(symbol: "cpu.fill", title: tr("Agents"), count: app.home.unreadReports, tint: Theme.violet)
                }
                .buttonStyle(.touch)
            }
            NavigationLink(value: Route.chats) {
                Tile(symbol: "bubble.left.and.bubble.right.fill", title: tr("Chats"), count: app.home.chats.filter { $0.unread > 0 }.count, tint: Theme.accent)
            }
            .buttonStyle(.touch)
        }
    }

    @ViewBuilder
    private var recent: some View {
        let chats = app.home.recentChats.prefix(4)
        if !chats.isEmpty {
            SectionTitle(text: tr("Recent"))
            ForEach(chats) { chat in
                NavigationLink(value: Route.chat(chat.id)) { ChatLine(chat: chat).card() }.buttonStyle(.touch)
            }
        }
    }
}

/// Nothing waits: said once, small.
private struct Calm: View {
    var body: some View {
        Label(tr("Nothing is waiting"), systemImage: "checkmark.circle.fill")
            .font(.footnote)
            .oneLine()
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.bottom, 2)
    }
}

/// The day with the coach in one line: how far, and what is next.
private struct CoachTile: View {
    let coach: CoachRow

    var body: some View {
        NavigationLink(value: Route.coach) {
            HStack(spacing: 11) {
                RingView(part: coach.ring.part, width: 6)
                    .frame(width: 46, height: 46)
                    .overlay {
                        if coach.ring.total > 0 {
                            Text("\(coach.ring.done)/\(coach.ring.total)")
                                .font(.system(size: 13, weight: .bold, design: .rounded))
                                .monospacedDigit()
                                .minimumScaleFactor(0.6)
                                .padding(8)
                        } else {
                            Image(systemName: "sparkles").font(.system(size: 16, weight: .semibold)).foregroundStyle(Theme.sky)
                        }
                    }
                VStack(alignment: .leading, spacing: 1) {
                    Text(coach.name.isEmpty ? tr("Coach") : coach.name)
                        .font(.system(.callout, design: .rounded, weight: .semibold))
                        .lineLimit(1)
                    if let next = coach.next {
                        Text(next.title).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                        if let at = next.at { Text(Moments.at(at)).font(.caption2).foregroundStyle(Theme.sky) }
                    } else {
                        Text(coach.ring.total > 0 ? tr("All done for today") : tr("A free day"))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
            }
            .card()
        }
        .buttonStyle(.touch)
        .accessibilityElement(children: .combine)
    }
}

/// What the coach said to a pressed button.
private struct CoachReply: View {
    let words: String
    let close: () -> Void

    var body: some View {
        Button(action: close) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: "sparkles").foregroundStyle(Theme.sky)
                Text(Inline.text(words)).font(.footnote).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .card(Theme.accent)
        }
        .buttonStyle(.touch)
        .accessibilityHint(tr("Closes the note"))
    }
}

private struct BusyLine<Sign: View>: View {
    let title: String
    let detail: String?
    let since: Double?
    @ViewBuilder let sign: () -> Sign

    var body: some View {
        HStack(spacing: 8) {
            sign()
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.system(.footnote, design: .rounded, weight: .semibold)).lineLimit(2)
                HStack(spacing: 4) {
                    if let detail { Text(Inline.plain(detail)).foregroundStyle(.secondary).lineLimit(1) }
                    Spacer(minLength: 0)
                    Elapsed(since: since).foregroundStyle(Theme.cyan)
                }
                .font(.caption2)
            }
        }
        .card(inset: 9)
        .accessibilityElement(children: .combine)
    }
}

private struct Tile: View {
    let symbol: String
    let title: String
    let count: Int
    let tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top) {
                Image(systemName: symbol).font(.system(size: 17, weight: .semibold)).foregroundStyle(.white)
                Spacer(minLength: 0)
                CountBadge(count: count, color: .white.opacity(0.25))
            }
            Text(title).font(.system(.footnote, design: .rounded, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.8)
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).fill(tint.opacity(0.42).gradient))
        .accessibilityElement(children: .combine)
    }
}

/// Before the first answer ever: finding the way, then what helps when there
/// is none.
private struct FirstLook: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if let trouble = app.home.trouble, !app.connecting {
            ConnectHelp(trouble: trouble)
        } else {
            VStack(spacing: 14) {
                Orb(size: 70, symbol: "antenna.radiowaves.left.and.right", mood: .thinking)
                Text(tr("Connecting…"))
                    .font(.system(.headline, design: .rounded))
            }
            .frame(maxWidth: .infinity, minHeight: 130)
            .accessibilityElement(children: .combine)
        }
    }
}
