import SwiftUI
import WidgetKit

@main
struct PolythWatchWidgets: WidgetBundle {
    var body: some Widget {
        GlanceWidget()
        TalkWidget()
    }
}

// MARK: What waits, and how the day goes

struct GlanceEntry: TimelineEntry {
    let date: Date
    /// Nil until the watch is connected.
    let glance: WatchGlance?

    /// The Smart Stack brings it up while something waits.
    var relevance: TimelineEntryRelevance? {
        guard let glance else { return nil }
        return TimelineEntryRelevance(score: glance.waiting > 0 ? 80 : glance.working > 0 ? 20 : 5)
    }
}

struct GlanceProvider: TimelineProvider {
    func placeholder(in context: Context) -> GlanceEntry { GlanceEntry(date: .now, glance: Self.example) }

    func getSnapshot(in context: Context, completion: @escaping (GlanceEntry) -> Void) {
        completion(GlanceEntry(date: .now, glance: context.isPreview ? Self.example : Self.kept))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<GlanceEntry>) -> Void) {
        Task {
            let glance = await Self.fresh() ?? Self.kept
            // The app redraws the face itself whenever it sees something new;
            // this is for the hours it is not opened.
            let next = Date.now.addingTimeInterval(glance.map { $0.working > 0 || $0.waiting > 0 ? 900 : 1800 } ?? 3600)
            completion(Timeline(entries: [GlanceEntry(date: .now, glance: glance)], policy: .after(next)))
        }
    }

    /// What the app saw last; its language is the widgets' too.
    private static var kept: WatchGlance? {
        let glance: WatchGlance? = WatchVault.read(.glance)
        if let language = glance?.language, language != WatchLanguage.own { WatchLanguage.own = language }
        return glance
    }

    /// A look of its own at the server, over the way the app was given. A
    /// watch that works through the iPhone shows what the app saw last.
    private static func fresh() async -> WatchGlance? {
        _ = kept
        guard let route = WatchVault.route else { return nil }
        let call = WatchCall(path: "/api/watch/overview", query: [("v", "2"), ("lang", WatchLanguage.code)])
        guard let answer = try? await WatchHTTP().send(call, to: route.origin, token: route.token), answer.ok,
              let overview = try? JSONDecoder().decode(Overview.self, from: answer.body) else { return nil }
        let glance = WatchGlance(overview, language: WatchLanguage.code)
        WatchVault.write(glance, to: .glance)
        return glance
    }

    private static var example: WatchGlance {
        var glance = WatchGlance()
        glance.coach = WatchGlance.Coach(name: tr("Coach"), done: 3, total: 5, next: nil, nextAt: nil)
        return glance
    }
}

struct GlanceWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "PolythGlance", provider: GlanceProvider()) { entry in
            GlanceFace(glance: entry.glance)
        }
        .configurationDisplayName("Polyth")
        .description(tr("What waits for you, and your day with the coach."))
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

private struct GlanceFace: View {
    let glance: WatchGlance?
    @Environment(\.widgetFamily) private var family

    var body: some View {
        Group {
            switch family {
            case .accessoryCorner: corner
            case .accessoryRectangular: rectangular
            case .accessoryInline: inline
            default: circular
            }
        }
        .widgetURL(URL(string: waiting > 0 || glance?.coach == nil ? "polyth-watch://needs" : "polyth-watch://coach"))
        .containerBackground(for: .widget) {
            LinearGradient(colors: [Colour.accent.opacity(0.55), Colour.violet.opacity(0.35)], startPoint: .topLeading, endPoint: .bottomTrailing)
        }
    }

    private var waiting: Int { glance?.waiting ?? 0 }

    @ViewBuilder
    private var circular: some View {
        if waiting > 0 {
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: -1) {
                    Image(systemName: "hand.raised.fill").font(.system(size: 12, weight: .bold)).foregroundStyle(Colour.amber).widgetAccentable()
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
            .tint(Colour.cyan)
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
                .foregroundStyle(Colour.amber)
                .widgetAccentable()
                .widgetLabel { Text(tr("Waiting for you")) }
        } else if let coach = glance?.coach, coach.total > 0 {
            Text("\(coach.done)/\(coach.total)")
                .font(.system(size: 18, weight: .bold, design: .rounded))
                .widgetLabel {
                    Gauge(value: coach.part) { Text(coach.name) }.tint(Colour.cyan).widgetAccentable()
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
                .tint(Colour.cyan)
                .scaleEffect(0.86)
                .frame(width: 42, height: 42)
                .widgetAccentable()
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(waiting > 0 ? tr("%lld waiting for you", waiting) : glance == nil ? "Polyth" : tr("Nothing is waiting"))
                    .font(.system(.headline, design: .rounded))
                    .foregroundStyle(waiting > 0 ? Colour.amber : .white)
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

// MARK: The microphone

private struct TalkEntry: TimelineEntry { let date: Date }

private struct TalkProvider: TimelineProvider {
    func placeholder(in context: Context) -> TalkEntry { TalkEntry(date: .now) }
    func getSnapshot(in context: Context, completion: @escaping (TalkEntry) -> Void) { completion(TalkEntry(date: .now)) }
    func getTimeline(in context: Context, completion: @escaping (Timeline<TalkEntry>) -> Void) {
        completion(Timeline(entries: [TalkEntry(date: .now)], policy: .never))
    }
}

/// One tap on the watch face and Polyth listens.
struct TalkWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "PolythTalk", provider: TalkProvider()) { _ in TalkFace() }
            .configurationDisplayName(tr("Talk to Polyth"))
            .description(tr("Opens Polyth and listens."))
            .supportedFamilies([.accessoryCircular, .accessoryCorner])
    }
}

private struct TalkFace: View {
    @Environment(\.widgetFamily) private var family

    var body: some View {
        ZStack {
            if family == .accessoryCircular { AccessoryWidgetBackground() }
            Image(systemName: "mic.fill")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(LinearGradient(colors: [Colour.cyan, Colour.pink], startPoint: .topLeading, endPoint: .bottomTrailing))
                .widgetAccentable()
        }
        .widgetLabel { Text("Polyth") }
        .accessibilityLabel(tr("Talk to Polyth"))
        .widgetURL(URL(string: "polyth-watch://talk"))
        .containerBackground(.clear, for: .widget)
    }
}

private enum Colour {
    static let cyan = Color(red: 0.10, green: 0.89, blue: 1.00)
    static let accent = Color(red: 0.17, green: 0.36, blue: 1.00)
    static let violet = Color(red: 0.56, green: 0.19, blue: 0.94)
    static let pink = Color(red: 0.88, green: 0.33, blue: 0.97)
    static let amber = Color(red: 1.00, green: 0.73, blue: 0.27)
}
