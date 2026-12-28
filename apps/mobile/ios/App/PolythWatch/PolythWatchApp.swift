import SwiftUI
import UserNotifications
import WatchKit

/// Polyth on the wrist: the coach, the agents and the chats, what waits for
/// the person, and a microphone on every page. It reaches the server by itself
/// and needs the iPhone only to be handed its way there once (`WatchLink`).
@main
struct PolythWatchApp: App {
    @WKApplicationDelegateAdaptor(WatchAppDelegate.self) private var delegate

    var body: some Scene {
        WindowGroup {
            RootView().environment(AppModel.shared)
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var phase

    var body: some View {
        @Bindable var navigator = app.navigator
        NavigationStack(path: $navigator.path) {
            HomeView().navigationDestination(for: Route.self) { page($0) }
        }
        .fullScreenCover(item: $navigator.talk) { talk in
            VoiceStage(
                title: tr("To: %@", talk.to.name), words: talk.words, send: tr("Send"),
                atOnce: app.preferences.sendsAtOnce, link: app.link
            ) { words, spoken in
                app.tell(talk.to, words, spoken: spoken)
            } close: {
                app.navigator.talk = nil
            }
        }
        // A new language draws every text again.
        .id(app.language)
        .environment(\.locale, WatchLanguage.locale)
        .environment(\.layoutDirection, WatchLanguage.readsRightToLeft ? .rightToLeft : .leftToRight)
        .environment(\.openURL, OpenURLAction { url in
            if app.navigator.open(url) { return .handled }
            guard url.scheme == "https" || url.scheme == "http" else { return .systemAction }
            WebPage.open(url)
            return .handled
        })
        .tint(Theme.sky)
        .onOpenURL { _ = app.navigator.open($0) }
        .onChange(of: phase, initial: true) { _, now in
            if now == .active { app.wake() } else { app.rest() }
        }
        .onChange(of: app.navigator.pending, initial: true) { app.fulfil() }
        .onChange(of: app.home.loadedAt) { app.fulfil() }
    }

    @ViewBuilder
    private func page(_ route: Route) -> some View {
        switch route {
        // A tapped notification may swap one page for another of its kind in
        // place: each is a view of its own.
        case .chat(let id): ChatView(model: app.chat(id)).id(route)
        case .sent(let id): SentView(id: id).id(route)
        case .agent(let id): AgentView(model: app.agent(id)).id(route)
        case .message(let chat, let seq):
            WholeView { [link = app.link] from in try await link.whole(chat, seq, from: from) }.id(route)
        case .report(let agent, let run):
            WholeView { [link = app.link] from in try await link.report(agent, run, from: from) }.id(route)
        case .chats: ChatsView()
        case .agents: AgentsView()
        case .coach: CoachView()
        case .newChat: NewChatView()
        case .settings: SettingsView()
        case .connect: ConnectView()
        case .faces: FacesView()
        }
    }
}

@MainActor
final class WatchAppDelegate: NSObject, WKApplicationDelegate, UNUserNotificationCenterDelegate {
    func applicationDidFinishLaunching() {
        AppModel.shared.start()
        UNUserNotificationCenter.current().delegate = self
    }

    func handle(_ backgroundTasks: Set<WKRefreshBackgroundTask>) {
        for task in backgroundTasks {
            if let task = task as? WKWatchConnectivityRefreshBackgroundTask {
                AppModel.shared.hold(task)
            } else {
                task.setTaskCompletedWithSnapshot(false)
            }
        }
    }

    /// Polyth's notifications reach the watch through the iPhone. A tap opens
    /// what the notification is about.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if let id = response.notification.request.content.userInfo["notificationId"] as? String, !id.isEmpty {
            Task { @MainActor in AppModel.shared.open(notification: id) }
        }
        completionHandler()
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }
}
