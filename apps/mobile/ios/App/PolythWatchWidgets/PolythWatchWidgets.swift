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
            GlanceOnFace(glance: entry.glance)
        }
        .configurationDisplayName("Polyth")
        .description(tr("What waits for you, and your day with the coach."))
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

private struct GlanceOnFace: View {
    let glance: WatchGlance?
    @Environment(\.widgetFamily) private var family

    var body: some View {
        GlanceFace(glance: glance, family: family)
            .widgetURL(URL(string: asks || glance?.coach == nil ? "polyth-watch://needs" : "polyth-watch://coach"))
            .containerBackground(for: .widget) {
                LinearGradient(colors: [Theme.accent.opacity(0.55), Theme.violet.opacity(0.35)], startPoint: .topLeading, endPoint: .bottomTrailing)
            }
    }

    private var asks: Bool { (glance?.waiting ?? 0) > 0 }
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
        StaticConfiguration(kind: "PolythTalk", provider: TalkProvider()) { _ in TalkOnFace() }
            .configurationDisplayName(tr("Talk to Polyth"))
            .description(tr("Opens Polyth and listens."))
            .supportedFamilies([.accessoryCircular, .accessoryCorner])
    }
}

private struct TalkOnFace: View {
    @Environment(\.widgetFamily) private var family

    var body: some View {
        TalkFace(family: family)
            .widgetURL(URL(string: "polyth-watch://talk"))
            .containerBackground(.clear, for: .widget)
    }
}
