import Foundation
import Observation
import Security
import WatchKit
import WidgetKit

/// The app as one piece: its parts, and what happens when the wrist goes up
/// and down.
@MainActor
@Observable
final class AppModel {
    static let shared: AppModel = {
        #if DEBUG
        if let demo = WatchDemo.app() { return demo }
        #endif
        return AppModel(phone: WatchPhone(), http: WatchHTTP())
    }()

    let link: WatchLink
    let desk: Desk
    let home: HomeModel
    let outbox: Outbox
    let coach: CoachModel
    let navigator = Navigator()
    let speaker = Speaker()
    let preferences = Preferences()

    /// The app is in front: only then its pages ask the server.
    private(set) var awake = false
    /// When it came to the front; the first seconds after are no error yet.
    private(set) var awakeAt = Date()
    private var patienceOver = false
    /// How long the way to the server may take to open before it is a trouble.
    @ObservationIgnored var patience = 6.0
    /// Every text is drawn anew when it changes.
    private(set) var language = WatchLanguage.code
    /// The last thing the person said went out by voice.
    @ObservationIgnored private(set) var spoke = false

    @ObservationIgnored private let phone: any PhoneLine
    /// The pages opened last keep what they showed.
    @ObservationIgnored private var chats: [ChatModel] = []
    @ObservationIgnored private var agents: [AgentModel] = []
    @ObservationIgnored private var place = ""
    @ObservationIgnored private var loops: [Task<Void, Never>] = []
    @ObservationIgnored private var glance: WatchGlance?

    init(phone: any PhoneLine, http: any WatchTransport, route: WatchRoute? = nil) {
        self.phone = phone
        link = WatchLink(phone: phone, http: http, route: route)
        desk = Desk(link: link)
        home = HomeModel(link: link, desk: desk)
        outbox = Outbox(link: link)
        coach = CoachModel(link: link)
    }

    func start() {
        Self.dropOldKeychain()
        glance = WatchVault.read(.glance)
        link.languageChanged = { [weak self] in self?.languageChanged() }
        home.glanced = { [weak self] in self?.show($0) }
        link.start()
        home.restore()
    }

    func wake() {
        guard !awake else { return }
        awake = true
        awakeAt = Date()
        patienceOver = false
        loops = [
            Task { [link] in await link.keepRoute() },
            Task { [home] in await home.follow() },
        ]
        bePatient()
        outbox.work()
        link.nudge.raise()
    }

    func rest() {
        guard awake else { return }
        awake = false
        loops.forEach { $0.cancel() }
        loops = []
        home.keep()
        finishSending()
    }

    private func bePatient() {
        loops.append(Task { [weak self, patience] in
            try? await Task.sleep(nanoseconds: UInt64(patience * 1_000_000_000))
            if !Task.isCancelled { self?.patienceOver = true }
        })
    }

    func hold(_ task: WKWatchConnectivityRefreshBackgroundTask) {
        if let phone = phone as? WatchPhone { phone.hold(task) } else { task.setTaskCompletedWithSnapshot(false) }
    }

    /// Looks again at once; the last failure is no longer shown.
    func retry() {
        awakeAt = Date()
        patienceOver = false
        bePatient()
        link.nudge.raise()
    }

    /// The first seconds after the wrist went up: the way to the server is
    /// still being found, so a failure is not shown yet.
    var connecting: Bool { !patienceOver && link.answeredAt.map { $0 < awakeAt } ?? true }

    // MARK: Pages

    func chat(_ id: String) -> ChatModel {
        dropOtherServers()
        if let index = chats.firstIndex(where: { $0.id == id }) {
            let model = chats.remove(at: index)
            chats.append(model)
            return model
        }
        let model = ChatModel(id: id, link: link, outbox: outbox)
        chats = chats.suffix(5) + [model]
        return model
    }

    func agent(_ id: String) -> AgentModel {
        dropOtherServers()
        if let model = agents.first(where: { $0.id == id }) { return model }
        let model = AgentModel(id: id, link: link, outbox: outbox)
        agents = agents.suffix(5) + [model]
        return model
    }

    private func dropOtherServers() {
        guard place != link.place else { return }
        if !place.isEmpty {
            chats = []
            agents = []
        }
        place = link.place
    }

    // MARK: Talking

    /// Whom the microphone of the home screen talks to: the coach, or a new
    /// chat where there is no coach.
    var listener: Listener? {
        if let coach = home.coach { return .coach(name: coach.name) }
        if home.overview == nil { return (glance?.coach).map { .coach(name: $0.name) } }
        return home.can.create ? project.map { .project(id: $0.id, name: $0.name) } : nil
    }

    /// Where a new chat starts: the project used last.
    var project: ProjectRow? {
        home.projects.first { $0.id == preferences.project } ?? home.projects.first
    }

    func talk(to listener: Listener, words: String = "") {
        speaker.stop()
        navigator.talk = Talk(to: listener, words: words)
    }

    /// Sends the person's words and shows where they went.
    func tell(_ listener: Listener, _ text: String, spoken: Bool = false) {
        spoke = spoken
        navigator.talk = nil
        switch listener {
        case .chat(let id, _):
            chat(id).send(text)
            navigator.show(.chat(id))
        case .agent(let id, _):
            agent(id).say(text)
            navigator.show(.agent(id))
        case .coach:
            let known = home.coach?.sessionId
            let seen = known.flatMap { id in chats.first { $0.id == id }?.thread.newest } ?? 0
            guard let letter = outbox.send(text, to: .coach, after: seen) else { return }
            navigator.show(known.map(Route.chat) ?? .sent(letter.id))
        case .project(let id, _):
            guard let letter = outbox.send(text, to: .project(id)) else { return }
            preferences.project = id
            navigator.open(.sent(letter.id))
        }
        Haptic.click.play()
    }

    // MARK: Asked for from outside

    /// Does what a tap on the watch face or a Siri phrase asked for.
    func fulfil() {
        guard let wish = navigator.pending else { return }
        switch wish {
        case .needs: navigator.home()
        case .coach: navigator.open(.coach)
        case .newChat: navigator.open(.newChat)
        case .talk:
            // Before the first answer nobody is there to talk to: it waits.
            guard let listener else { return }
            navigator.home()
            talk(to: listener)
        }
        navigator.pending = nil
    }

    /// A tapped notification opens what it is about.
    func open(notification id: String) {
        Task {
            if home.overview == nil { _ = try? await home.load() }
            guard let notice = try? await link.notice(id), let route = home.place(of: notice) else { return }
            navigator.open(route)
        }
    }

    /// What waits, in one sentence for Siri.
    func summary() async -> String {
        do { _ = try await home.load() } catch { return Trouble(error).title }
        let waiting = home.needs.count + home.waitingChats.count
        let first = home.needs.first.map { "\($0.name): \($0.words)" }
        let head = waiting == 0 ? tr("Nothing is waiting for you.") : tr("%lld things are waiting for you.", waiting)
        return [head, first].compactMap { $0 }.joined(separator: " ")
    }

    // MARK: Around the app

    func choose(language code: String?) {
        WatchLanguage.own = code
        languageChanged()
    }

    private func languageChanged() {
        guard language != WatchLanguage.code else { return }
        language = WatchLanguage.code
        // The server's own words come in the new language too.
        link.nudge.raise()
        if var glance {
            glance.language = language
            show(glance)
        }
    }

    /// The watch face shows the same; it is redrawn only when it would differ.
    private func show(_ fresh: WatchGlance) {
        let same = glance?.looksLike(fresh) ?? false
        glance = fresh
        WatchVault.write(fresh, to: .glance)
        if !same { WidgetCenter.shared.reloadAllTimelines() }
    }

    /// A message that is on its way when the wrist goes down still arrives.
    private func finishSending() {
        guard outbox.undelivered.contains(where: { $0.state == .sending }) else { return }
        let done = DispatchSemaphore(value: 0)
        Task { [outbox] in
            for _ in 0..<60 where outbox.undelivered.contains(where: { $0.state == .sending }) {
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
            done.signal()
        }
        ProcessInfo.processInfo.performExpiringActivity(withReason: "Sending a message") { expired in
            if expired { done.signal() } else { done.wait() }
        }
    }

    /// The first version of the app kept its route elsewhere.
    private static func dropOldKeychain() {
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.polyth.mobile.watchkitapp.direct",
        ] as CFDictionary)
    }
}
