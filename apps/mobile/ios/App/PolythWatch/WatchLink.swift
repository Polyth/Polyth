import Foundation
import Observation

/// The watch's way to the server.
///
/// First choice is the watch's own HTTPS route (`WatchRoute`), which works with
/// or without the iPhone. The iPhone hands it over by itself as soon as both
/// apps are installed; the watch asks for it too (`keepRoute`). A watch may also
/// be connected with a one-time code and then takes no part of the iPhone's
/// connection. Only while there is no route, or it does not answer, requests go
/// through Polyth on the iPhone (`PolythWatchBridge`). Whichever way answers is
/// good: a person with one of them open never sees a page of help.
@MainActor
@Observable
final class WatchLink {
    enum Way: Equatable {
        case none
        case direct
        case phone
    }

    private(set) var phoneRoute: WatchRoute?
    private(set) var codeRoute: WatchRoute?
    /// How the last answer came, and when.
    private(set) var way: Way = .none
    private(set) var answeredAt: Date?
    /// Why the last request found no way; nil once one did.
    private(set) var trouble: Trouble?
    /// The server the iPhone uses now, by its opaque key.
    private(set) var phoneServer: String?
    /// The server took the watch's code connection back.
    private(set) var codeEnded = false

    /// Raised when it is worth looking again at once: a way may have opened, or
    /// the person just did something. Every loop that waits listens to it.
    @ObservationIgnored let nudge = Signal()
    /// The language chosen on the iPhone changed.
    @ObservationIgnored var languageChanged: (() -> Void)?

    @ObservationIgnored let phone: any PhoneLine
    @ObservationIgnored private let http: any WatchTransport
    @ObservationIgnored private var unpaired = false
    /// The server refused the iPhone's route: ask for a new one.
    @ObservationIgnored private var refused = false
    /// The iPhone's server has no public address: everything goes through it.
    @ObservationIgnored private var relayOnly: (server: String, at: Date)?
    /// The own route did not answer while the iPhone was near: until then the
    /// iPhone is asked first, longer with every silence in a row.
    @ObservationIgnored private var rest: (until: Date, silences: Int)?
    /// It was silent and the iPhone's way worked: the server may have moved to
    /// another address, which only the iPhone can tell.
    @ObservationIgnored private var moved = false
    @ObservationIgnored private var movedAt: Date?
    /// A route for a server other than the one the iPhone names: it waits until
    /// the iPhone names it, or is of one the iPhone has left.
    @ObservationIgnored private var early: [String: Any]?
    @ObservationIgnored private var wordLeftAt: Date?
    @ObservationIgnored private var told: String?

    /// `route`: a way that is there from the start (checks and the demo).
    init(phone: any PhoneLine, http: any WatchTransport, route: WatchRoute? = nil) {
        self.phone = phone
        self.http = http
        if route?.source == .code { codeRoute = route } else { phoneRoute = route }
    }

    /// The route in use: the person's own code goes before the iPhone's.
    var route: WatchRoute? { codeRoute ?? phoneRoute }

    /// Which server is shown. When it changes, what was loaded is another
    /// server's.
    var place: String { route?.server ?? phoneServer ?? "" }

    func start() {
        phoneRoute = WatchVault.read(.phoneRoute) ?? phoneRoute
        codeRoute = WatchVault.read(.codeRoute) ?? codeRoute
        phone.news = { [weak self] in self?.hear($0) }
        phone.start()
    }

    // MARK: Requests

    /// Puts a request to the iPhone.
    private typealias Ask = @MainActor @Sendable () async throws -> [String: Any]

    func get<Answer: Decodable>(_ path: String, _ query: [(String, String)] = [], hold: Int = 0) async throws -> Answer {
        try await answer(WatchCall(path: path, query: query, hold: hold))
    }

    /// The answer and its bytes, for a page that is kept for the next launch.
    func page<Answer: Decodable>(_ path: String, _ query: [(String, String)] = [], hold: Int = 0) async throws -> (Answer, Data) {
        let answer = try await send(WatchCall(path: path, query: query, hold: hold))
        return (try Self.read(answer), answer.body)
    }

    @discardableResult
    func post<Answer: Decodable>(_ path: String, _ body: some Encodable, timeout: TimeInterval = 15) async throws -> Answer {
        let data = try JSONEncoder().encode(body)
        return try await answer(WatchCall(method: "POST", path: path, body: data, contentType: "application/json", timeout: timeout))
    }

    private func answer<Answer: Decodable>(_ call: WatchCall) async throws -> Answer {
        try Self.read(try await send(call))
    }

    private static func read<Answer: Decodable>(_ answer: WatchAnswer) throws -> Answer {
        guard answer.ok else { throw Trouble(status: answer.status, refusal: answer.refusal) }
        do {
            return try JSONDecoder().decode(Answer.self, from: answer.body)
        } catch {
            throw Trouble.unreadable
        }
    }

    private func send(_ plain: WatchCall) async throws -> WatchAnswer {
        var call = plain
        if call.path.hasPrefix("/api/watch/") {
            call.query += [("v", "2"), ("lang", WatchLanguage.code)]
        }
        do {
            let answer = try await reach(call)
            trouble = nil
            answeredAt = Date()
            return answer
        } catch let failure as Trouble {
            trouble = failure
            throw failure
        }
    }

    private func reach(_ call: WatchCall) async throws -> WatchAnswer {
        try await reach(call) {
            var message: [String: Any] = ["op": "request", "method": call.method, "path": call.target(holding: false)]
            if let body = call.body { message["body"] = body }
            return try await self.phone.ask(message, within: 25)
        }
    }

    /// One request, by whichever way is open; `ask` puts it to the iPhone. A
    /// message and a new chat carry their own key, so a request the server may
    /// have taken already lands once even when it is sent again the other way.
    private func reach(_ call: WatchCall, _ ask: @escaping Ask) async throws -> WatchAnswer {
        let rested = resting
        if !rested, let answer = try await quickest(call, ask) { return answer }
        if codeRoute != nil { throw Trouble.offline }
        guard await phoneNear() else {
            // The route may have arrived while the watch waited for the iPhone.
            if let answer = try await direct(call) { return answer }
            throw away
        }
        do {
            return try await relay(ask)
        } catch let failure as Trouble where rested {
            // The iPhone cannot help now: the own route gets its turn after all.
            if let answer = try await direct(call) { return answer }
            throw failure
        }
    }

    /// Whether the iPhone goes first for now.
    private var resting: Bool {
        guard let rest, codeRoute == nil else { return false }
        return rest.until > Date() && phone.reachable
    }

    private enum Leg: Sendable {
        case own(WatchAnswer?)
        case phone(WatchAnswer?)
    }

    /// The own route. When it keeps a page waiting for seconds and the iPhone
    /// is near, that is asked as well, and the first answer counts.
    private func quickest(_ call: WatchCall, _ ask: @escaping Ask) async throws -> WatchAnswer? {
        guard phoneRoute != nil, codeRoute == nil, call.method == "GET", call.hold == 0 else { return try await direct(call) }
        return try await withThrowingTaskGroup(of: Leg.self) { group in
            group.addTask { .own(try await self.direct(call)) }
            group.addTask {
                try await Task.sleep(nanoseconds: 3_000_000_000)
                return .phone(await self.beside(ask))
            }
            defer { group.cancelAll() }
            while let leg = try await group.next() {
                switch leg {
                case .own(let answer): return answer
                case .phone(let answer?): return answer
                case .phone(nil): continue
                }
            }
            return nil
        }
    }

    private func beside(_ ask: @escaping Ask) async -> WatchAnswer? {
        guard phone.reachable, let answer = try? await relay(ask) else { return nil }
        silent()
        return answer
    }

    /// The answer over the watch's own route, or nil when it has none or gets
    /// none there.
    private func direct(_ call: WatchCall) async throws -> WatchAnswer? {
        guard let route else { return nil }
        do {
            let answer = try await http.send(call, to: route.origin, token: route.token)
            guard answer.fromServer else { throw NoAnswer() }
            if answer.status == 401 {
                refuse(route)
                // A code connection the server ended leaves the iPhone's.
                return route.source == .code && self.route != nil ? try await direct(call) : nil
            }
            rest = nil
            way = .direct
            return answer
        } catch is NoAnswer {
            silent()
            return nil
        }
    }

    /// The own route did not answer. Away from the iPhone it stays the only way.
    private func silent() {
        let before = rest?.silences ?? 0
        rest = phone.reachable ? (Date().addingTimeInterval(min(45 * pow(2, Double(before)), 600)), before + 1) : nil
    }

    private func relay(_ ask: Ask) async throws -> WatchAnswer {
        guard let reply = try? await ask() else {
            try Task.checkCancellation()
            throw away
        }
        let answer = try Self.relayed(reply)
        way = .phone
        // Here the own route was silent, or there is none.
        if phoneRoute != nil, !refused, movedAt.map({ $0.timeIntervalSinceNow < -3600 }) ?? true {
            moved = true
            movedAt = Date()
            nudge.raise()
        }
        return answer
    }

    private static func relayed(_ reply: [String: Any]) throws -> WatchAnswer {
        if let code = reply["error"] as? String { throw Trouble(relay: code) }
        guard let status = reply["status"] as? Int, let body = reply["body"] as? Data else { throw Trouble.unreadable }
        return WatchAnswer(status: status, body: body)
    }

    /// The text of a recording. The iPhone gets it as a file, because it is
    /// larger than a message may be.
    func transcribe(_ recording: URL) async throws -> String {
        guard let audio = try? Data(contentsOf: recording, options: .mappedIfSafe) else { throw Trouble.invalid }
        let call = WatchCall(method: "POST", path: "/api/watch/transcribe", body: audio, contentType: "audio/wav", timeout: 60)
        let answer = try await reach(call) { try await self.phone.transcribe(recording, within: 90) }
        let text: Transcript = try Self.read(answer)
        return text.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Waits a moment for the iPhone: right after launch and when the wrist is
    /// raised the session needs a second or two before it counts as reachable.
    private func phoneNear(within seconds: Double = 4) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while !(phone.ready && phone.reachable) {
            let left = end.timeIntervalSinceNow
            if left <= 0 || Task.isCancelled || (phone.ready && !phone.appInstalled) { return false }
            await nudge.wait(min(left, 0.5))
        }
        return true
    }

    /// Why neither way is open.
    private var away: Trouble {
        if phoneRoute != nil && !refused { return .offline }
        if phone.ready && !phone.appInstalled { return .phoneWithoutApp }
        if unpaired { return .phoneUnpaired }
        if phone.ready && phone.locked { return .phoneLocked }
        return refused ? .expired : .phoneAway
    }

    // MARK: The route from the iPhone

    /// Keeps the watch's own route in order while the app is in front: gets one
    /// when there is none, when the iPhone changed servers, when the server
    /// refused the last one and when it may have moved.
    func keepRoute() async {
        var pause = 2.0
        while !Task.isCancelled {
            if wantsRoute {
                if await ask() { pause = 2 } else { leaveWord() }
            } else {
                pause = 2
            }
            await nudge.wait(wantsRoute ? pause : 600)
            pause = min(pause * 2, 30)
        }
    }

    private var wantsRoute: Bool {
        guard codeRoute == nil, !unpaired else { return false }
        if let relayOnly, relayOnly.server == phoneServer, relayOnly.at.timeIntervalSinceNow > -600 { return false }
        guard let phoneRoute else { return true }
        return refused || moved || (phoneServer != nil && phoneServer != phoneRoute.server)
    }

    /// Asks the iPhone; false when it did not answer.
    private func ask() async -> Bool {
        guard await phoneNear() else { return false }
        var message: [String: Any] = ["op": "direct", "refresh": refused || moved]
        if let phoneRoute { message["have"] = phoneRoute.server }
        guard let reply = try? await phone.ask(message, within: 25) else { return false }
        return take(reply)
    }

    /// An answer about the route, or one the iPhone sent by itself. True when it
    /// settles the question for now.
    @discardableResult
    private func take(_ answer: [String: Any]) -> Bool {
        if let code = answer["error"] as? String {
            // The iPhone left its server or lost its pairing: so does the watch.
            if code == "needs-pairing" || code == "device-revoked" {
                unpaired = code == "needs-pairing"
                dropPhoneRoute()
                return true
            }
            return false
        }
        guard let server = answer["server"] as? String, !server.isEmpty else { return false }
        moved = false
        if answer["keep"] as? Bool == true {
            phoneServer = server
            unpaired = false
            return phoneRoute?.server == server
        }
        guard let origin = answer["origin"] as? String, let token = answer["token"] as? String else {
            phoneServer = server
            unpaired = false
            relayOnly = (server, Date())
            dropPhoneRoute()
            return true
        }
        let issuedAt = (answer["issuedAt"] as? NSNumber)?.doubleValue ?? Date().timeIntervalSince1970 * 1000
        // The queue may deliver an older route after a newer one was asked for.
        if let phoneRoute, phoneRoute.issuedAt >= issuedAt { return true }
        guard let route = WatchRoute(server: server, origin: origin, token: token, source: .phone, issuedAt: issuedAt) else { return false }
        phoneServer = server
        unpaired = false
        refused = false
        relayOnly = nil
        rest = nil
        phoneRoute = route
        WatchVault.write(route, to: .phoneRoute)
        tell()
        nudge.raise()
        return true
    }

    private func dropPhoneRoute() {
        refused = false
        moved = false
        if phoneRoute != nil {
            phoneRoute = nil
            WatchVault.remove(.phoneRoute)
        }
        tell()
    }

    private func refuse(_ route: WatchRoute) {
        switch route.source {
        case .phone:
            guard route == phoneRoute else { return }
            refused = true
        case .code:
            guard route == codeRoute else { return }
            codeRoute = nil
            codeEnded = true
            WatchVault.remove(.codeRoute)
        }
        tell()
        nudge.raise()
    }

    /// The iPhone is out of reach: it finds this note when it is back.
    private func leaveWord() {
        guard phone.ready, phone.appInstalled, wordLeftAt.map({ $0.timeIntervalSinceNow < -900 }) ?? true else { return }
        wordLeftAt = Date()
        phone.leave(["op": "direct-wanted"])
    }

    /// What the iPhone should know: for which server the watch holds a route.
    private func tell() {
        guard phone.ready else { return }
        var state: [String: Any] = ["v": 2, "refused": refused, "code": codeRoute != nil]
        if let phoneRoute { state["have"] = phoneRoute.server }
        let words = "\(refused) \(codeRoute != nil) \(phoneRoute?.server ?? "")"
        guard words != told else { return }
        told = words
        state["at"] = Date().timeIntervalSince1970 * 1000
        phone.tell(state)
    }

    private func hear(_ news: PhoneNews) {
        switch news {
        case .ready:
            hear(context: phone.context)
            tell()
            nudge.raise()
        case .reach:
            nudge.raise()
        case .context(let context):
            hear(context: context)
        case .note(let note):
            guard note["op"] as? String == "route" else { return }
            if phone.context["v"] == nil || phone.context["server"] as? String == note["server"] as? String {
                take(note)
            } else {
                early = note
            }
        }
    }

    private func hear(context: [String: Any]) {
        guard context["v"] != nil else { return }
        if let language = context["language"] as? String, WatchLanguage.all.contains(language), language != WatchLanguage.phone {
            WatchLanguage.phone = language
            languageChanged?()
        }
        guard context["paired"] as? Bool == true, let server = context["server"] as? String else {
            unpaired = true
            phoneServer = nil
            dropPhoneRoute()
            return
        }
        unpaired = false
        phoneServer = server
        if context["relayOnly"] as? Bool == true {
            relayOnly = (server, Date())
            if phoneRoute?.server != server { dropPhoneRoute() }
        } else if let note = early, note["server"] as? String == server {
            early = nil
            take(note)
        }
        nudge.raise()
    }

    // MARK: Connecting with a code

    enum CodeTrouble: String, Error {
        /// Not an address.
        case address
        /// Nothing answers there.
        case silent
        /// Something answers, but it is not Polyth with this feature.
        case stranger
        case wrongCode
    }

    /// Connects the watch to the server at `address` with the code its Link
    /// page shows. From then on the iPhone takes no part.
    func connect(address: String, code: String) async throws {
        guard let origin = WatchRoute.origin(address) else { throw CodeTrouble.address }
        let body = try JSONEncoder().encode(ClaimBody(code: code, name: "Apple Watch"))
        let call = WatchCall(method: "POST", path: "/api/watch-claim", body: body, contentType: "application/json", timeout: 20)
        let answer: WatchAnswer
        do {
            answer = try await http.send(call, to: origin, token: nil)
        } catch is NoAnswer {
            throw CodeTrouble.silent
        }
        if answer.status == 403, answer.refusal == "code-refused" { throw CodeTrouble.wrongCode }
        if (502...504).contains(answer.status) || answer.status >= 520 { throw CodeTrouble.silent }
        guard answer.ok, let claimed = try? JSONDecoder().decode(Claimed.self, from: answer.body),
              let route = WatchRoute(
                server: "code:\(origin.absoluteString)", origin: origin.absoluteString, token: claimed.token,
                source: .code, issuedAt: Date().timeIntervalSince1970 * 1000
              ) else { throw CodeTrouble.stranger }
        codeEnded = false
        rest = nil
        codeRoute = route
        WatchVault.write(route, to: .codeRoute)
        tell()
        nudge.raise()
    }

    /// Goes back to the iPhone's connection and gives the code one up.
    func forgetCode() async {
        guard let route = codeRoute else { return }
        codeRoute = nil
        codeEnded = false
        WatchVault.remove(.codeRoute)
        tell()
        nudge.raise()
        guard let body = try? JSONEncoder().encode(ReleaseBody(token: route.token)) else { return }
        let call = WatchCall(method: "DELETE", path: "/api/watch-claim", body: body, contentType: "application/json")
        _ = try? await http.send(call, to: route.origin, token: nil)
    }
}
