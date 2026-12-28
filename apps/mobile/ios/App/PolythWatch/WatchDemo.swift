#if DEBUG
import Foundation

/// Invented chats, agents and a coach, for screenshots and for trying the app
/// without a server: `-PolythDemo <screen>` as a launch argument, or
/// `<screen>-end` for the lower end of its page. Everything goes through the
/// real models and the real JSON of the contract.
@MainActor
enum WatchDemo {
    private static let asked = UserDefaults.standard.string(forKey: "PolythDemo")
    static let showsEnd = asked?.hasSuffix("-end") ?? false
    static let screen = asked.map { showsEnd ? String($0.dropLast(4)) : $0 }

    static func app() -> AppModel? {
        guard let screen else { return nil }
        let route = WatchRoute(
            server: "demo-\(screen)-\(WatchLanguage.code)", origin: "https://polyth.example.com", token: "pwc_demo",
            source: screen == "settings" ? .code : .phone, issuedAt: 1
        )
        let reaches = screen != "offline"
        let app = AppModel(phone: DemoPhone(reachable: !reaches), http: DemoServer(screen: screen, ukrainian: WatchLanguage.code == "uk"), route: reaches ? route : nil)
        app.patience = 0
        Voice.pretends = true
        UserDefaults.standard.set("polyth.example.com", forKey: "connect.address")
        switch screen {
        case "question", "form": app.navigator.path = [.chat("payments")]
        case "chat", "risky": app.navigator.path = [.chat("release")]
        case "chats": app.navigator.path = [.chats]
        case "reading": app.navigator.path = [.chat("notes")]
        case "agents": app.navigator.path = [.agents]
        case "agent": app.navigator.path = [.agent("servers")]
        case "coach": app.navigator.path = [.coach]
        case "newchat": app.navigator.path = [.newChat]
        case "settings": app.navigator.path = [.settings]
        case "faces", "facesneeds": app.navigator.path = [.faces]
        case "connect", "code": app.navigator.path = [.connect]
        case "voice": app.navigator.pending = .talk
        default: break
        }
        return app
    }
}

private final class DemoPhone: PhoneLine {
    var news: ((PhoneNews) -> Void)?
    let ready = true
    /// Near, but it answers nothing: the watch need not wait for it.
    let reachable: Bool
    let appInstalled = true
    let locked = false
    let context: [String: Any] = [:]

    init(reachable: Bool) { self.reachable = reachable }

    func start() {}
    func ask(_ message: [String: Any], within seconds: Double) async throws -> [String: Any] { throw NoAnswer() }
    func leave(_ note: [String: Any]) {}
    func tell(_ state: [String: Any]) {}
    func transcribe(_ recording: URL, within seconds: Double) async throws -> [String: Any] { throw NoAnswer() }
}

/// Answers the watch's requests from memory.
private struct DemoServer: WatchTransport {
    typealias JSON = [String: Any]
    let screen: String
    let ukrainian: Bool

    private func say(_ english: String, _ inUkrainian: String) -> String { ukrainian ? inUkrainian : english }

    /// Milliseconds, `minutes` from now.
    private func at(_ minutes: Double) -> Double { ((Date().timeIntervalSince1970 + minutes * 60) * 1000).rounded() }

    func send(_ call: WatchCall, to origin: URL, token: String?) async throws -> WatchAnswer {
        // The second look finds nothing new, like a server that waits.
        if call.hold > 0 { try await Task.sleep(nanoseconds: 20_000_000_000) }
        let parts = call.path.split(separator: "/").map(String.init)
        let answer: JSON
        switch (parts.dropFirst(2).first, parts.dropFirst(3).first) {
        case ("overview", _): answer = overview
        case ("chats", let id?) where parts.count == 4: answer = chat(id)
        case ("agents", _) where parts.count == 4: answer = agent
        case ("coach", nil): answer = coach
        default: answer = ["ok": true]
        }
        return WatchAnswer(status: 200, body: try JSONSerialization.data(withJSONObject: answer))
    }

    // MARK: Home

    private var overview: JSON {
        var answer: JSON = [
            "server": "Polyth", "tag": "1", "now": at(0), "chats": chats, "agents": agents,
            "projects": [
                ["id": "site", "name": say("Website", "Вебсайт")],
                ["id": "app", "name": say("Mobile app", "Мобільний застосунок")],
                ["id": "home", "name": say("Home", "Дім")],
            ],
            "can": ["message": true, "create": true, "respond": true, "control": true, "dictate": true],
            "coach": [
                "name": say("Coach", "Коуч"), "sessionId": "coach", "ring": ["done": 3, "total": 5], "cards": 1,
                "next": ["kind": "task", "id": "bank", "title": say("Call the bank", "Подзвонити в банк"), "at": at(95)],
            ],
        ]
        answer["needs"] = screen == "needs" || screen == "facesneeds" ? needs : [JSON]()
        return answer
    }

    private var release: JSON {
        [
            "id": "r1", "kind": "permission", "chatId": "release", "at": at(-3), "title": say("Run a command", "Виконати команду"),
            "detail": "npm run release -- --channel beta", "risk": "medium", "allow": "tap", "seen": "1", "answerable": true,
        ]
    }

    private var push: JSON {
        [
            "id": "r2", "kind": "permission", "chatId": "release", "at": at(-1), "title": say("Run a command", "Виконати команду"),
            "detail": "git push --force origin main", "risk": "high", "reasons": ["history-rewrite", "remote-change"],
            "allow": "confirm", "seen": "1", "answerable": true,
        ]
    }

    private var disk: JSON {
        [
            "runId": "run3", "index": 0, "kind": "decision",
            "text": say("The disk is 91% full. Delete logs older than 30 days?", "Диск заповнено на 91%. Видалити журнали, старші за 30 днів?"),
        ]
    }

    private var evening: JSON {
        [
            "id": "card1", "title": say("How was the walk?", "Як прогулянка?"), "at": at(-26),
            "body": say("You planned 30 minutes before lunch.", "Ви планували 30 хвилин до обіду."),
            "actions": [
                ["id": "done", "title": say("Done", "Зроблено")],
                ["id": "later", "title": say("Move to the evening", "Перенести на вечір")],
            ],
        ]
    }

    private var needs: [JSON] {
        [
            ["key": "permission:r1", "from": "chat", "name": say("Release 2.4", "Реліз 2.4"), "at": at(-3), "chatId": "release", "request": release],
            ["key": "agent:servers:run3:0", "from": "agent", "name": say("Server watch", "Нагляд за серверами"), "at": at(-12), "agentId": "servers", "need": disk],
            ["key": "coach:card1", "from": "coach", "name": say("Coach", "Коуч"), "at": at(-26), "card": evening],
        ]
    }

    private var chats: [JSON] {
        [
            [
                "id": "release", "title": say("Release 2.4", "Реліз 2.4"), "projectName": say("Mobile app", "Мобільний застосунок"),
                "state": screen == "needs" ? "attention" : "working", "updatedAt": at(-3), "since": at(-4.4),
                "preview": say("Tests are green, preparing the build.", "Тести зелені, готую збірку."),
            ],
            [
                "id": "payments", "title": say("Payment page", "Сторінка оплати"), "projectName": say("Website", "Вебсайт"),
                "state": "idle", "updatedAt": at(-41), "unread": 1,
                "preview": say("The form is ready. Shall I add Apple Pay too?", "Форма готова. Додати ще й Apple Pay?"),
            ],
            [
                "id": "notes", "title": say("How to speed up the site", "Як прискорити сайт"), "projectName": say("Website", "Вебсайт"),
                "state": "idle", "updatedAt": at(-150), "pinned": true,
                "preview": say("Three changes give most of the speed.", "Три зміни дають майже все прискорення."),
            ],
            [
                "id": "trip", "title": say("Weekend in the mountains", "Вихідні в горах"), "projectName": say("Home", "Дім"),
                "state": "idle", "updatedAt": at(-1500), "mine": true, "preview": say("Find a cabin with a sauna", "Знайди будиночок із сауною"),
            ],
        ]
    }

    // MARK: Agents

    private var agents: [JSON] {
        [
            [
                "id": "servers", "name": say("Server watch", "Нагляд за серверами"), "icon": "monitor", "color": "blue",
                "phase": screen == "needs" || screen == "agents" || screen == "agent" ? "needs-you" : "idle",
                "unread": 0, "asks": screen == "needs" || screen == "agents" || screen == "agent" ? 1 : 0,
                "headline": say("Disk is 91% full", "Диск заповнено на 91%"), "at": at(-12), "nextWake": at(48),
            ],
            [
                "id": "prices", "name": say("Price tracker", "Стеження за цінами"), "icon": "chart", "color": "green", "phase": "working",
                "activity": say("Comparing 14 shops", "Порівнює 14 магазинів"), "since": at(-1.2), "unread": 0, "asks": 0, "at": at(-60),
            ],
            [
                "id": "news", "name": say("Morning digest", "Ранковий огляд"), "icon": "docs", "color": "purple", "phase": "unread",
                "headline": say("5 things worth knowing today", "5 новин, вартих уваги сьогодні"), "unread": 1, "asks": 0, "at": at(-190),
            ],
            [
                "id": "tests", "name": say("Test keeper", "Доглядач тестів"), "icon": "flask", "color": "amber", "phase": "paused",
                "unread": 0, "asks": 0, "at": at(-2900),
            ],
        ]
    }

    private var agent: JSON {
        [
            "tag": "1", "agent": agents[0], "requests": [JSON](), "older": true, "queued": [JSON](),
            "feed": [
                [
                    "runId": "run3", "at": at(-12), "status": "ok", "signal": "alert", "said": [String](), "unread": false,
                    "headline": say("Disk is 91% full", "Диск заповнено на 91%"),
                    "blocks": [
                        ["k": "p", "t": say("Logs of the last months take **40 GB**. Everything else is fine:", "Журнали за останні місяці займають **40 ГБ**. Решта в нормі:")],
                        ["k": "li", "t": say("Memory: 58%", "Пам'ять: 58%")],
                        ["k": "li", "t": say("Backups: made at 04:00", "Резервні копії: зроблено о 04:00")],
                    ],
                    "needs": [disk],
                ],
                [
                    "runId": "run2", "at": at(-72), "status": "ok", "signal": "update", "said": [say("Check the certificates too", "Перевір ще й сертифікати")],
                    "headline": say("Certificates are valid until March", "Сертифікати дійсні до березня"), "blocks": [JSON](), "needs": [JSON](),
                ],
            ],
        ]
    }

    // MARK: Coach

    private var coach: JSON {
        [
            "tag": "1",
            "day": [
                "projectId": "home", "name": say("Coach", "Коуч"), "sessionId": "coach", "ring": ["done": 3, "total": 5], "overdue": 1,
                "cards": [JSON](),
                "today": [
                    ["kind": "task", "id": "bank", "title": say("Call the bank", "Подзвонити в банк"), "at": at(95), "minutes": 15, "done": false],
                    ["kind": "practice", "id": "read", "title": say("Read before sleep", "Почитати перед сном"), "minutes": 20, "done": false],
                    ["kind": "practice", "id": "walk", "title": say("Walk before lunch", "Прогулянка до обіду"), "minutes": 30, "done": true],
                    ["kind": "task", "id": "plan", "title": say("Plan the week", "Спланувати тиждень"), "done": true],
                    ["kind": "task", "id": "mail", "title": say("Answer the school", "Відповісти школі"), "done": true],
                ],
            ],
        ]
    }

    // MARK: Chats

    private func chat(_ id: String) -> JSON {
        var row = chats.first { $0["id"] as? String == id } ?? chats[0]
        var answer: JSON = ["tag": "1", "older": id == "notes", "queued": [JSON](), "requests": [JSON]()]
        switch id {
        case "payments":
            row["state"] = "attention"
            answer["messages"] = [
                user(1, say("Make the payment page simpler", "Зроби сторінку оплати простішою")),
                assistant(2, [["k": "p", "t": say("One form instead of three, and the total is always in sight.", "Одна форма замість трьох, а сума завжди на видноті.")]]),
            ]
            let first: JSON = [
                "id": "pay", "text": say("Which way to pay comes first?", "Який спосіб оплати показати першим?"), "kind": "single", "required": true, "other": true,
                "options": [
                    ["value": "apple", "label": "Apple Pay", "detail": say("Fastest on phones", "Найшвидше на телефоні")],
                    ["value": "card", "label": say("Card", "Картка"), "detail": say("Works for everyone", "Працює в усіх")],
                ],
            ]
            let second: JSON = [
                "id": "where", "title": say("Countries", "Країни"), "text": say("Where do we start?", "Де починаємо?"), "kind": "multi", "required": true,
                "options": [
                    ["value": "ua", "label": say("Ukraine", "Україна")],
                    ["value": "pl", "label": say("Poland", "Польща")],
                ],
            ]
            answer["requests"] = [[
                "id": "q1", "kind": "question", "chatId": id, "at": at(-2), "title": say("Which way to pay comes first?", "Який спосіб оплати показати першим?"),
                "questions": screen == "form" ? [first, second] : [first],
            ]]
        case "notes":
            answer["messages"] = [
                user(3, say("What slows the site down?", "Що сповільнює сайт?")),
                assistant(4, [
                    ["k": "h", "d": 2, "t": say("Three changes give most of the speed", "Три зміни дають майже все прискорення")],
                    ["k": "li", "n": 1, "t": say("**Pictures**: smaller sizes save 1.8 s", "**Зображення**: менші розміри заощадять 1,8 с")],
                    ["k": "li", "n": 2, "t": say("**Fonts**: two instead of five", "**Шрифти**: два замість п'яти")],
                    ["k": "li", "n": 3, "t": say("**Cache**: keep `/assets` for a year", "**Кеш**: зберігати `/assets` рік")],
                    ["k": "q", "t": say("The first page opens in 0.9 s instead of 3.4 s.", "Перша сторінка відкривається за 0,9 с замість 3,4 с.")],
                    ["k": "row", "c": [say("Pictures", "Зображення"), say("Before: 2.4 MB", "Було: 2,4 МБ"), say("After: 310 KB", "Стало: 310 КБ")]],
                ]),
            ]
            answer["suggestion"] = say("Start with the pictures", "Почни із зображень")
        default:
            row["state"] = "working"
            answer["messages"] = [
                user(5, say("Prepare the beta release", "Підготуй бета-реліз")),
                assistant(6, [
                    ["k": "p", "t": say("Tests are green. Next comes the build:", "Тести зелені. Далі збірка:")],
                    ["k": "li", "done": true, "t": say("Version is 2.4.0", "Версія 2.4.0")],
                    ["k": "li", "done": true, "t": say("Release notes are written", "Опис змін написано")],
                    ["k": "li", "done": false, "t": say("Build for testers", "Збірка для тестувальників")],
                ]),
            ]
            answer["activity"] = ["kind": "tool", "tool": say("terminal", "термінал"), "text": "npm run build:ios", "since": at(-4.4)]
            if screen == "risky" { answer["requests"] = [push] }
        }
        answer["chat"] = row
        return answer
    }

    private func user(_ seq: Int, _ text: String) -> JSON { ["id": "m\(seq)", "seq": seq, "role": "user", "text": text] }
    private func assistant(_ seq: Int, _ blocks: [JSON]) -> JSON { ["id": "m\(seq)", "seq": seq, "role": "assistant", "blocks": blocks] }
}
#endif
