import SwiftUI

/// The day with the coach: how it goes, what is next, what the coach asks.
struct CoachView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let model = app.coach
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if let day = model.day {
                    head(day, model.ring)
                    ForEach(cards(day)) { CoachAsk(card: $0).card(Theme.amber) }
                    ForEach(app.outbox.letters.filter { $0.target == .coach && $0.state != .sent }) { LetterLine(letter: $0) }
                    today(day)
                    if let chat = day.sessionId ?? app.home.coach?.sessionId {
                        NavigationLink(value: Route.chat(chat)) {
                            Label(tr("Open the conversation"), systemImage: "bubble.left.and.text.bubble.right")
                        }
                        .buttonStyle(.pill())
                    }
                    if let trouble = model.trouble, !app.connecting { TroubleLine(trouble: trouble) }
                } else if let trouble = model.trouble, !app.connecting {
                    TroublePage(trouble: trouble) { app.link.nudge.raise() }
                } else {
                    Loading()
                }
            }
            .padding(.horizontal, 4)
        }
        .backdrop(Theme.violet)
        .navigationTitle(model.day.map { $0.name.isEmpty ? tr("Coach") : $0.name } ?? app.home.coach?.name ?? tr("Coach"))
        .safeAreaInset(edge: .bottom) {
            TalkBar(to: app.home.can.message ? app.home.coach.map { .coach(name: $0.name) } : nil) {
                if let chat = model.day?.sessionId ?? app.home.coach?.sessionId {
                    Button { app.navigator.show(.chat(chat)) } label: { BarIcon(symbol: "bubble.left.fill") }
                        .accessibilityLabel(tr("Open the conversation"))
                }
            }
        }
        .task(id: app.awake) { if app.awake { await model.follow() } }
    }

    private func cards(_ day: CoachDay) -> [CoachCard] {
        day.cards.filter { $0.answered == nil && app.desk.isOpen($0.key) }
    }

    private func head(_ day: CoachDay, _ ring: CoachRing) -> some View {
        HStack(spacing: 12) {
            RingView(part: ring.part, width: 8)
                .frame(width: 66, height: 66)
                .overlay {
                    Text("\(ring.done)/\(ring.total)")
                        .font(.system(.body, design: .rounded, weight: .bold))
                        .monospacedDigit()
                        .contentTransition(.numericText())
                        .minimumScaleFactor(0.7)
                        .padding(12)
                }
            VStack(alignment: .leading, spacing: 2) {
                Text(words(ring)).font(.system(.headline, design: .rounded)).lineLimit(3)
                if day.overdue > 0 {
                    Text(tr("%lld overdue", day.overdue)).font(.footnote).foregroundStyle(Theme.amber)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 4)
        .padding(.bottom, 2)
        .accessibilityElement(children: .combine)
    }

    private func words(_ ring: CoachRing) -> String {
        if ring.total == 0 { return tr("A free day") }
        return ring.done >= ring.total ? tr("All done for today") : tr("%lld left today", ring.total - ring.done)
    }

    @ViewBuilder
    private func today(_ day: CoachDay) -> some View {
        if day.today.isEmpty {
            EmptyNote(symbol: "sun.max", title: tr("Nothing planned"), detail: tr("Tell your coach what today should bring."))
        } else {
            SectionTitle(text: tr("Today"))
            ForEach(day.today) { CoachLine(item: $0) }
        }
    }
}

/// One thing of the day; a tap ticks it off.
private struct CoachLine: View {
    @Environment(AppModel.self) private var app
    let item: CoachItem

    var body: some View {
        let done = app.coach.isDone(item)
        Button { app.coach.toggle(item) } label: {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: done ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 21, weight: .medium))
                    .foregroundStyle(done ? Theme.green : .secondary)
                    .contentTransition(.symbolEffect(.replace))
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.system(.callout, design: .rounded, weight: .medium))
                        .strikethrough(done, color: .secondary)
                        .foregroundStyle(done ? .secondary : .primary)
                        .multilineTextAlignment(.leading)
                    if let detail = item.detail, !detail.isEmpty {
                        Text(detail).font(.caption2).foregroundStyle(.secondary).lineLimit(3).multilineTextAlignment(.leading)
                    }
                    if !facts.isEmpty {
                        Label(facts, systemImage: item.kind == .practice ? "repeat" : "clock")
                            .font(.caption2)
                            .foregroundStyle(Theme.sky)
                    }
                }
                Spacer(minLength: 0)
            }
            .card()
        }
        .buttonStyle(.touch)
        .disabled(item.kind == .other || !app.home.can.control)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([item.title, facts].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityValue(done ? tr("Done") : tr("Not done"))
        .accessibilityAddTraits(.isButton)
    }

    private var facts: String {
        [item.at.map { Moments.at($0) }, item.minutes.map { tr("%lld min", $0) }].compactMap { $0 }.joined(separator: " · ")
    }
}
