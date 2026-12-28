import SwiftUI
import WidgetKit

/// What waits and how the day goes, in each shape a watch face has. The widgets
/// draw it there; the app draws it on the page that tells how to add them.
struct GlanceFace: View {
    /// Nil until the watch is connected.
    let glance: WatchGlance?
    let family: WidgetFamily

    var body: some View {
        switch family {
        case .accessoryCorner: corner
        case .accessoryRectangular: rectangular
        case .accessoryInline: inline
        default: circular
        }
    }

    private var waiting: Int { glance?.waiting ?? 0 }

    @ViewBuilder
    private var circular: some View {
        if waiting > 0 {
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: -1) {
                    Image(systemName: "hand.raised.fill").font(.system(size: 12, weight: .bold)).foregroundStyle(Theme.amber).widgetAccentable()
                    Text(String(waiting)).font(.system(size: 21, weight: .bold, design: .rounded)).monospacedDigit()
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(tr("%lld waiting for you", waiting))
        } else if let coach = glance?.coach, coach.total > 0 {
            Gauge(value: coach.part) {
                Image(systemName: "sparkles")
            } currentValueLabel: {
                Text("\(coach.done)/\(coach.total)").font(.system(size: 15, weight: .bold, design: .rounded)).monospacedDigit()
            }
            .gaugeStyle(.accessoryCircularCapacity)
            .tint(Theme.cyan)
            .widgetAccentable()
            .accessibilityLabel(tr("%lld of %lld done today", coach.done, coach.total))
        } else {
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: working > 0 ? "circle.dotted" : "sparkles").font(.system(size: 20, weight: .semibold)).widgetAccentable()
            }
            .accessibilityLabel("Polyth")
        }
    }

    private var working: Int { glance?.working ?? 0 }

    @ViewBuilder
    private var corner: some View {
        if waiting > 0 {
            Text(String(waiting))
                .font(.system(size: 24, weight: .bold, design: .rounded))
                .foregroundStyle(Theme.amber)
                .widgetAccentable()
                .widgetLabel { Text(tr("Waiting for you")) }
        } else if let coach = glance?.coach, coach.total > 0 {
            Text("\(coach.done)/\(coach.total)")
                .font(.system(size: 18, weight: .bold, design: .rounded))
                .widgetLabel {
                    Gauge(value: coach.part) { Text(coach.name) }.tint(Theme.cyan).widgetAccentable()
                }
        } else {
            Image(systemName: "sparkles")
                .font(.system(size: 20, weight: .semibold))
                .widgetAccentable()
                .widgetLabel { Text("Polyth") }
        }
    }

    private var inline: some View {
        Label(line, systemImage: waiting > 0 ? "hand.raised.fill" : "sparkles").privacySensitive(waiting == 0)
    }

    private var line: String {
        if waiting > 0 { return tr("%lld waiting for you", waiting) }
        if let next = glance?.coach?.next { return next }
        if let coach = glance?.coach, coach.total > 0 { return "\(coach.name) \(coach.done)/\(coach.total)" }
        return "Polyth"
    }

    private var rectangular: some View {
        HStack(alignment: .center, spacing: 9) {
            if let coach = glance?.coach, coach.total > 0 {
                Gauge(value: coach.part) {
                    EmptyView()
                } currentValueLabel: {
                    Text("\(coach.done)/\(coach.total)").font(.system(size: 13, weight: .bold, design: .rounded))
                }
                .gaugeStyle(.accessoryCircularCapacity)
                .tint(Theme.cyan)
                .scaleEffect(0.86)
                .frame(width: 42, height: 42)
                .widgetAccentable()
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(waiting > 0 ? tr("%lld waiting for you", waiting) : glance == nil ? "Polyth" : tr("Nothing is waiting"))
                    .font(.system(.headline, design: .rounded))
                    .foregroundStyle(waiting > 0 ? Theme.amber : .white)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .widgetAccentable()
                if let detail {
                    Text(detail).font(.footnote).lineLimit(2).foregroundStyle(.secondary).privacySensitive()
                }
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    private var detail: String? {
        guard let glance else { return tr("Open the app to connect.") }
        if glance.waiting > 0, let first = glance.first { return first }
        if let next = glance.coach?.next {
            guard let at = glance.coach?.nextAt else { return next }
            return "\(at.moment.formatted(Date.FormatStyle(locale: WatchLanguage.locale).hour().minute())) \(next)"
        }
        return glance.working > 0 ? tr("%lld working", glance.working) : nil
    }
}

/// The microphone on a watch face.
struct TalkFace: View {
    let family: WidgetFamily

    var body: some View {
        ZStack {
            if family == .accessoryCircular { AccessoryWidgetBackground() }
            Image(systemName: "mic.fill")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(LinearGradient(colors: [Theme.cyan, Theme.pink], startPoint: .topLeading, endPoint: .bottomTrailing))
                .widgetAccentable()
        }
        .widgetLabel { Text("Polyth") }
        .accessibilityLabel(tr("Talk to Polyth"))
    }
}
