import SwiftUI

/// How long ago, kept current while it is on the screen.
struct Ago: View {
    let at: Double?

    var body: some View {
        if let at {
            TimelineView(.everyMinute) { timeline in
                Text(Moments.ago(at, now: max(timeline.date, .now)))
            }
        }
    }
}

/// A clock that counts how long something has been running.
struct Elapsed: View {
    let since: Double?

    var body: some View {
        if let since {
            Text(since.moment, style: .timer)
                .monospacedDigit()
                .lineLimit(1)
                // The clock asks for room for hours it does not have yet.
                .frame(maxWidth: 46, alignment: .trailing)
                .multilineTextAlignment(.trailing)
        }
    }
}

/// Something is being worked on: a dot that breathes.
struct WorkingDot: View {
    var color = Theme.cyan
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        Image(systemName: "circle.fill")
            .font(.system(size: 8))
            .foregroundStyle(color)
            .symbolEffect(.pulse, options: .repeating, isActive: !still)
            .accessibilityHidden(true)
    }
}

/// How much is new.
struct CountBadge: View {
    let count: Int
    var color = Theme.accent

    var body: some View {
        if count > 0 {
            Text(count > 99 ? "99+" : String(count))
                .font(.system(size: 12, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(color == Theme.amber ? .black : .white)
                .padding(.horizontal, 6)
                .frame(minWidth: 20, minHeight: 20)
                .background(Capsule().fill(color))
        }
    }
}

struct SectionTitle: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(.footnote, design: .rounded, weight: .semibold))
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.top, 6)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The way out of a page that lies over another one.
struct CloseItem: ToolbarContent {
    let close: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button(action: close) { Image(systemName: "xmark").foregroundStyle(.white) }
                .tint(Theme.quiet)
                .accessibilityLabel(tr("Close"))
        }
    }
}

/// One numbered step of an instruction.
struct StepLine: View {
    let number: Int
    let words: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Text(String(number))
                .font(.system(size: 12, weight: .bold, design: .rounded))
                .frame(width: 19, height: 19)
                .background(Circle().fill(Theme.accent))
            Text(words).font(.footnote)
        }
        .accessibilityElement(children: .combine)
    }
}

/// A closed circle for a day that is done.
struct RingView: View {
    let part: Double
    var width: CGFloat = 6

    var body: some View {
        ZStack {
            Circle().stroke(.white.opacity(0.15), lineWidth: width)
            if part > 0 {
                Circle()
                    .trim(from: 0, to: part)
                    .stroke(
                        AngularGradient(
                            colors: [Theme.cyan, Theme.accent, Theme.violet, Theme.pink],
                            center: .center, startAngle: .zero, endAngle: .degrees(360 * part)
                        ),
                        style: StrokeStyle(lineWidth: width, lineCap: .round)
                    )
                    .rotationEffect(.degrees(-90))
            }
        }
        .padding(width / 2)
        .animation(.spring(duration: 0.5), value: part)
        .accessibilityHidden(true)
    }
}

/// A line that says what is wrong right now, small enough to leave the rest
/// readable.
struct TroubleLine: View {
    let trouble: Trouble
    var detail: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: trouble.symbol)
            VStack(alignment: .leading, spacing: 1) {
                Text(trouble.title)
                if let detail { Text(detail).foregroundStyle(.secondary) }
            }
        }
        .font(.footnote)
        .foregroundStyle(Theme.amber)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 8)
        .accessibilityElement(children: .combine)
    }
}

/// A whole page about one trouble, with what helps.
struct TroublePage: View {
    let trouble: Trouble
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: trouble.symbol)
                .font(.system(size: 28, weight: .medium))
                .foregroundStyle(Theme.amber)
                .padding(.top, 6)
            Text(trouble.title)
                .font(.system(.headline, design: .rounded))
            Text(trouble.advice)
                .font(.footnote)
                .foregroundStyle(.secondary)
            Button(tr("Try again"), action: retry)
                .buttonStyle(.pill(.filled(Theme.accent)))
                .doubleTap()
                .padding(.top, 4)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 6)
    }
}

/// Nothing here yet.
struct EmptyNote: View {
    let symbol: String
    let title: String
    var detail: String?

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: symbol)
                .font(.system(size: 26, weight: .medium))
                .foregroundStyle(Theme.sky)
            Text(title)
                .font(.system(.headline, design: .rounded))
            if let detail {
                Text(detail).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 14)
        .padding(.horizontal, 8)
        .accessibilityElement(children: .combine)
    }
}

/// While the first answer is on its way.
struct Loading: View {
    var words: String?

    var body: some View {
        VStack(spacing: 8) {
            ProgressView().frame(height: 34)
            if let words {
                Text(words).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 96)
    }
}

// MARK: Agents

/// An agent's own sign, as the Agents page of Polyth shows it.
struct AgentBadge: View {
    let agent: AgentRow
    var size: CGFloat = 30

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.48, weight: .semibold))
            .foregroundStyle(color)
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: size * 0.32, style: .continuous).fill(color.opacity(0.22)))
            .accessibilityHidden(true)
    }

    var color: Color {
        switch agent.color {
        case "blue": return Theme.sky
        case "green": return Theme.green
        case "amber": return Theme.amber
        case "purple": return Color(red: 0.76, green: 0.56, blue: 1.00)
        case "red": return Theme.red
        default: return Color(white: 0.78)
        }
    }

    private var symbol: String {
        switch agent.icon {
        case "assist": return "wand.and.stars"
        case "review": return "checkmark.seal.fill"
        case "eye": return "eye.fill"
        case "bell": return "bell.fill"
        case "chart": return "chart.bar.fill"
        case "schedule": return "calendar"
        case "shield": return "shield.fill"
        case "terminal": return "terminal.fill"
        case "brain": return "brain.head.profile"
        case "search": return "magnifyingglass"
        case "monitor": return "waveform.path.ecg"
        case "code": return "chevron.left.forwardslash.chevron.right"
        case "flask": return "flask.fill"
        case "compass": return "safari.fill"
        case "docs": return "doc.text.fill"
        case "chat": return "bubble.left.and.bubble.right.fill"
        default: return "cpu.fill"
        }
    }
}

extension AgentRow {
    /// What it is doing, in one line.
    var state: String {
        switch phase {
        case .needsYou: return tr("Waits for you")
        case .review: return tr("Has a report for you")
        case .working: return activity ?? tr("Working")
        case .alert: return tr("Found a problem")
        case .stopped: return tr("Stopped after errors")
        case .unread: return headline ?? tr("New report")
        case .paused: return tr("Paused")
        case .draft: return tr("Not started yet")
        case .idle:
            if let headline { return headline }
            return nextWake.map { tr("Wakes at %@", Moments.at($0)) } ?? tr("At rest")
        }
    }

    var tint: Color {
        switch phase {
        case .needsYou, .review: return Theme.amber
        case .alert, .stopped: return Theme.red
        case .working: return Theme.cyan
        case .unread: return Theme.sky
        default: return .secondary
        }
    }
}
