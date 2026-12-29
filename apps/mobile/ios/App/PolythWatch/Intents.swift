import AppIntents

/// "Talk to my coach in Polyth": opens the app already listening.
struct TalkIntent: AppIntent {
    static let title: LocalizedStringResource = "Talk to Polyth"
    static let description = IntentDescription("Opens Polyth and listens: your coach gets what you say.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        AppModel.shared.navigator.pending = .talk
        return .result()
    }
}

struct NewChatIntent: AppIntent {
    static let title: LocalizedStringResource = "New chat"
    static let description = IntentDescription("Opens Polyth where a new chat starts.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        AppModel.shared.navigator.pending = .newChat
        return .result()
    }
}

/// Answered by voice without opening the app.
struct WaitingIntent: AppIntent {
    static let title: LocalizedStringResource = "What is waiting for me"
    static let description = IntentDescription("Says how many questions and approvals wait for you in Polyth.")

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        .result(dialog: IntentDialog(stringLiteral: await AppModel.shared.summary()))
    }
}

struct PolythShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: TalkIntent(),
            phrases: ["Talk to \(.applicationName)", "Ask my coach in \(.applicationName)"],
            shortTitle: "Talk", systemImageName: "mic.fill"
        )
        AppShortcut(
            intent: WaitingIntent(),
            phrases: ["What is waiting in \(.applicationName)", "Check \(.applicationName)"],
            shortTitle: "What is waiting", systemImageName: "tray.full.fill"
        )
        AppShortcut(
            intent: NewChatIntent(),
            phrases: ["New chat in \(.applicationName)", "Start a chat in \(.applicationName)"],
            shortTitle: "New chat", systemImageName: "square.and.pencil"
        )
    }
}
