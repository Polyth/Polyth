import SwiftUI
import UserNotifications
import WatchKit

/// Polyth on the wrist: see what your agents are doing, read a chat, answer
/// by voice, start a new one. A companion of Polyth for iPhone: it talks to
/// the server directly when the server has a public origin, and through the
/// iPhone otherwise (see `WatchLink`).
@main
struct PolythWatchApp: App {
    @WKApplicationDelegateAdaptor(WatchAppDelegate.self) private var delegate
    @StateObject private var store = WatchStore.shared

    var body: some Scene {
        WindowGroup {
            NavigationStack(path: $store.path) {
                ChatsView()
                    .navigationDestination(for: Route.self) { route in
                        switch route {
                        case .chat(let id):
                            // A tapped notification may swap one chat for
                            // another in place: each chat is its own view.
                            ChatView(chatID: id).id(id)
                        case .newChat:
                            NewChatView()
                        }
                    }
            }
            .environmentObject(store)
        }
    }
}

final class WatchAppDelegate: NSObject, WKApplicationDelegate, UNUserNotificationCenterDelegate {
    func applicationDidFinishLaunching() {
        WatchLink.shared.start()
        UNUserNotificationCenter.current().delegate = self
    }

    /// Polyth's notifications reach the watch through the iPhone. A tap opens
    /// the chat the notification is about.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let payload = response.notification.request.content.userInfo
        if let id = payload["notificationId"] as? String, !id.isEmpty {
            Task { @MainActor in
                await WatchStore.shared.open(notification: id)
            }
        }
        completionHandler()
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }
}
