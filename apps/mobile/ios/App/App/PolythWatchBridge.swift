import CryptoKit
import Foundation
import UIKit
import WatchConnectivity
import WebKit

/// Connects the Apple Watch app to the Polyth server this phone is paired with.
///
/// watchOS allows neither the link's QUIC transport nor a second device
/// identity on the watch. So the phone does two things for it:
///
/// - It hands over a route. When the server has a public HTTPS origin, the
///   phone asks it over the link for a token of the watch's own
///   (`POST /api/tunnel/companion`) and gives the watch that origin and token.
///   From then on the watch talks to the server itself, with or without this
///   phone; the token speaks for this phone, reaches only `/api/watch/*` and
///   one notification read, and dies with this phone's pairing. The phone's
///   own identity never leaves it. The phone does not wait to be asked: it
///   sends the route once the watch app is installed and a server is connected
///   (`offer`), as a queued transfer that arrives even when the watch is out of
///   reach at that moment. The watch may ask too (`direct`, `direct-wanted`).
/// - It relays (`request`, `transcribe`) while the watch has no route of its
///   own or that route does not answer, through `PolythLinkRuntime`, as the
///   paired device it already is. Only `/api/watch/*` is relayed, plus the read
///   of one notification (to open what a tapped notification is about).
///
/// Without secrets, each side keeps the other informed by application context:
/// the phone names its server (an opaque key), whether it has one and the
/// person's language; the watch names the server it holds a route for, whether
/// that route was refused and whether it was connected with a code instead.
///
/// This file is compiled into the app only together with the watch app
/// (`scripts/configure-ios-watch.mjs`); `AppDelegate` finds it by name.
@objc(PolythWatchBridge)
final class PolythWatchBridge: NSObject, WCSessionDelegate {
    private static let shared = PolythWatchBridge()
    private static let pathPrefix = "/api/watch/"
    /// WatchConnectivity refuses large interactive messages; the server keeps
    /// every watch answer well below this, so a larger one is a fault.
    private static let maximumReplyBytes = 60 * 1024
    /// One short recording: 60 s of 16 kHz mono PCM is 1.9 MB.
    private static let maximumAudioBytes = 2 * 1024 * 1024
    private static let audioTypes: Set<String> = ["audio/wav", "audio/mp4"]
    /// The languages Polyth speaks (`LOCALES` of `@polyth/contracts`).
    private static let languages: Set<String> = ["uk", "en", "de", "fr", "pl", "pt-BR", "it", "es", "zh-CN", "bg", "ar", "pt"]
    private static let languageKey = "polyth-watch.language"
    /// Set once this phone had a server. While it cannot be read, nothing can.
    private static let hadServerKey = "polyth-watch.had-server"

    private let queue = DispatchQueue(label: "com.polyth.mobile.watch-relay", qos: .userInitiated, attributes: .concurrent)
    /// Routes are asked for one at a time: each new token replaces the last.
    /// Everything below up to `failures` is touched only on this queue.
    private let offering = DispatchQueue(label: "com.polyth.mobile.watch-offer", qos: .userInitiated)
    private var nextOffer: DispatchWorkItem?
    /// The watch asked for a route and has no answer yet.
    private var asked = false
    /// Servers without a public origin (or an older version): relay only.
    private var relayOnly: [String: Date] = [:]
    private var failures = 0
    private var observers: [NSObjectProtocol] = []
    private var lastConnection: String?

    @objc static func start() {
        guard WCSession.isSupported() else { return }
        shared.observe()
        let session = WCSession.default
        session.delegate = shared
        session.activate()
    }

    /// A new server, a watch app installed a minute ago or a language changed
    /// in Settings all show up while this app is in front.
    private func observe() {
        guard observers.isEmpty else { return }
        lastConnection = PolythLinkRuntime.shared.currentConnectionID
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.offer(after: 2)
                // The page has set its language by then.
                DispatchQueue.main.asyncAfter(deadline: .now() + 6) { self?.noteLanguage() }
            },
            center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.noteLanguage()
            },
            center.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                let connection = PolythLinkRuntime.shared.currentConnectionID
                guard connection != self.lastConnection else { return }
                self.lastConnection = connection
                self.offer(after: 1)
            },
        ]
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        // When the watch itself woke this app, its own question goes first.
        if activationState == .activated { offer(after: 2) }
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    func sessionDidDeactivate(_ session: WCSession) {
        // The person switched to another watch: listen to that one.
        session.activate()
    }

    /// The watch app was installed or removed, or another watch was paired.
    func sessionWatchStateDidChange(_ session: WCSession) { offer() }

    /// The watch app came to the front near this phone.
    func sessionReachabilityDidChange(_ session: WCSession) {
        if session.isReachable { offer() }
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) { offer() }

    /// `{op: "direct-wanted"}`: the watch could not reach the phone and left
    /// word that it needs a route.
    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        if userInfo["op"] as? String == "direct-wanted" { offer(asked: true) }
    }

    /// `{op: "request", method, path, body?}` answers `{status, body}` or
    /// `{error}`; `{op: "direct", have?, refresh}` answers the watch's direct
    /// route. The watch is waiting on this reply with the app in front.
    /// Anything else (`wake`, before a recording comes) only gets this app
    /// running.
    func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        let reply = Reply(replyHandler)
        if message["op"] as? String == "direct" {
            let have = message["have"] as? String
            let refresh = message["refresh"] as? Bool ?? false
            let background = Self.beginBackground()
            offering.async {
                defer { Self.endBackground(background) }
                // It waited behind another question for too long: the watch has
                // been told and asks again if the answer to that one is no help.
                guard reply.awaited else { return }
                let answer = Self.directRoute(have: have, refresh: refresh)
                let inTime = reply.give(answer)
                self.settle(answer, session)
                if !inTime { Self.post(answer, to: session) }
            }
            return
        }
        guard message["op"] as? String == "request",
              let method = message["method"] as? String, method == "GET" || method == "POST",
              let path = message["path"] as? String,
              Self.relayed(path) || (method == "GET" && Self.notificationRead(path)) else {
            reply.give(["error": "request-denied"])
            return
        }
        let body = message["body"] as? Data
        let background = Self.beginBackground()
        queue.async {
            let answer = Self.exchange(
                method: method,
                path: path,
                contentType: body == nil ? nil : "application/json",
                body: body
            )
            reply.give(answer)
            Self.endBackground(background)
        }
    }

    /// A recording to transcribe: `{op: "transcribe", id, contentType,
    /// language?}`. The text goes back as a `transcript` message keyed by `id`.
    func session(_ session: WCSession, didReceive file: WCSessionFile) {
        // The system deletes the file when this method returns: read it now.
        guard let metadata = file.metadata,
              metadata["op"] as? String == "transcribe",
              let id = metadata["id"] as? String, id.count <= 64 else { return }
        let contentType = metadata["contentType"] as? String ?? ""
        let audio = try? Data(contentsOf: file.fileURL, options: .mappedIfSafe)
        guard Self.audioTypes.contains(contentType), let audio, !audio.isEmpty, audio.count <= Self.maximumAudioBytes else {
            Self.deliver(["op": "transcript", "id": id, "error": "audio-invalid"], to: session)
            return
        }
        var path = "\(Self.pathPrefix)transcribe"
        if let language = metadata["language"] as? String, Self.languageTag(language) {
            path += "?language=\(language)"
        }
        let recording = Data(audio)
        let background = Self.beginBackground()
        queue.async {
            var answer = Self.exchange(method: "POST", path: path, contentType: contentType, body: recording)
            answer["op"] = "transcript"
            answer["id"] = id
            Self.deliver(answer, to: session)
            Self.endBackground(background)
        }
    }

    // MARK: Handing over the route

    /// Gives the watch its route without being asked, when it needs one. Every
    /// trigger may call this: the work runs once, a moment after the last.
    private func offer(after delay: TimeInterval = 0, asked: Bool = false, again: Bool = false) {
        offering.async {
            self.nextOffer?.cancel()
            if asked { self.asked = true }
            if !again { self.failures = 0 }
            let work = DispatchWorkItem { [weak self] in self?.offerNow() }
            self.nextOffer = work
            self.offering.asyncAfter(deadline: .now() + delay, execute: work)
        }
    }

    private func offerNow() {
        let session = WCSession.default
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        publish(to: session)
        guard let connection = PolythLinkRuntime.shared.currentConnectionID,
              asked || wantsRoute(Self.serverKey(connection), session) else { return }
        let background = Self.beginBackground()
        defer { Self.endBackground(background) }
        let answer = Self.directRoute(have: nil, refresh: true)
        settle(answer, session)
        Self.post(answer, to: session)
        if answer["error"] != nil {
            // The link is still connecting, or the phone is offline.
            let pauses: [TimeInterval] = [5, 15, 45, 120]
            guard failures < pauses.count else { return }
            failures += 1
            offer(after: pauses[failures - 1], again: true)
        }
    }

    /// Whether the watch needs a route for `server`. It says itself which
    /// server it holds one for and whether that one was refused; a route sent
    /// after the watch last spoke is still on its way or not looked at yet.
    private func wantsRoute(_ server: String, _ session: WCSession) -> Bool {
        let said = session.receivedApplicationContext
        if said["code"] as? Bool == true { return false }
        if said["have"] as? String == server && said["refused"] as? Bool != true { return false }
        if let since = relayOnly[server], Date().timeIntervalSince(since) < 3600 { return false }
        guard let last = Self.lastOffer(session), last.server == server else { return true }
        let age = Self.now() - last.at
        let spoken = (said["at"] as? Double ?? 0) > last.at
        return age > (spoken ? 60_000 : 3 * 86_400_000)
    }

    /// Keeps what an answer about the route means for the next offer.
    private func settle(_ answer: [String: Any], _ session: WCSession) {
        guard answer["error"] == nil, let server = answer["server"] as? String else { return }
        failures = 0
        asked = false
        if let issuedAt = answer["issuedAt"] as? Double {
            relayOnly[server] = nil
            // Only the newest token counts.
            Self.cancelRoutes(session)
            Self.keepOffer(Offer(server: server, at: issuedAt), session)
        } else if answer["keep"] == nil {
            relayOnly[server] = Date()
        }
        publish(to: session)
    }

    /// Queues a new route: it arrives even when the watch is away now.
    private static func post(_ answer: [String: Any], to session: WCSession) {
        guard answer["token"] != nil else { return }
        session.transferUserInfo(answer.merging(["op": "route"]) { $1 })
    }

    /// Takes back routes the watch has not got yet, all or those of any other
    /// server than `kept`: one that comes late would lead it to the wrong place.
    private static func cancelRoutes(_ session: WCSession, besides kept: String? = nil) {
        for transfer in session.outstandingUserInfoTransfers where transfer.userInfo["op"] as? String == "route" {
            if kept == nil || transfer.userInfo["server"] as? String != kept { transfer.cancel() }
        }
    }

    /// The phone's side of the application context; nothing secret in it.
    private func publish(to session: WCSession) {
        var state: [String: Any] = ["v": 2, "paired": false]
        let defaults = UserDefaults.standard
        if let connection = PolythLinkRuntime.shared.currentConnectionID {
            let server = Self.serverKey(connection)
            state["paired"] = true
            state["server"] = server
            if relayOnly[server] != nil { state["relayOnly"] = true }
            Self.cancelRoutes(session, besides: relayOnly[server] == nil ? server : nil)
            if !defaults.bool(forKey: Self.hadServerKey) { defaults.set(true, forKey: Self.hadServerKey) }
        } else if !defaults.bool(forKey: Self.hadServerKey) {
            // After a restart nothing can be read until the first unlock. That
            // is not "no server", which would take the watch's own route away.
            // A phone that never had one says so when the watch asks.
            return
        } else {
            Self.cancelRoutes(session)
        }
        if let language = defaults.string(forKey: Self.languageKey) { state["language"] = language }
        guard session.isWatchAppInstalled, !NSDictionary(dictionary: session.applicationContext).isEqual(to: state) else { return }
        try? session.updateApplicationContext(state)
    }

    /// When the last route for which server was sent to the watch paired now.
    /// It lives in that watch's own directory, which the system removes with
    /// the watch app, so a reinstalled app is offered a route again.
    private struct Offer: Codable {
        let server: String
        let at: Double
    }

    private static func lastOffer(_ session: WCSession) -> Offer? {
        guard let file = session.watchDirectoryURL?.appendingPathComponent("route-offer.json"),
              let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(Offer.self, from: data)
    }

    private static func keepOffer(_ offer: Offer, _ session: WCSession) {
        guard let directory = session.watchDirectoryURL, let data = try? JSONEncoder().encode(offer) else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? data.write(to: directory.appendingPathComponent("route-offer.json"), options: .atomic)
    }

    private static func now() -> Double { Date().timeIntervalSince1970 * 1000 }

    /// The page names the language the person chose in Polyth on its root
    /// element. It is kept, so a background launch without a page knows it.
    private func noteLanguage() {
        guard let page = Self.page() else { return }
        page.evaluateJavaScript("document.documentElement.lang") { [weak self] value, _ in
            guard let language = value as? String, Self.languages.contains(language),
                  language != UserDefaults.standard.string(forKey: Self.languageKey) else { return }
            UserDefaults.standard.set(language, forKey: Self.languageKey)
            self?.offer()
        }
    }

    private static func page() -> WKWebView? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        for window in windows.filter(\.isKeyWindow) + windows {
            if let found = webView(in: window) { return found }
        }
        return nil
    }

    private static func webView(in view: UIView) -> WKWebView? {
        if let found = view as? WKWebView { return found }
        for child in view.subviews {
            if let found = webView(in: child) { return found }
        }
        return nil
    }

    /// `{server, keep: true}` while the watch already holds the token of the
    /// phone's current server; `{server, origin, token, issuedAt}` with a new
    /// one when it does not (or the old one was refused); `{server}` alone when
    /// that server has no public origin; `{error}` when the phone cannot ask.
    /// A new token replaces the previous one on the server (which stays good
    /// until the new one is used), so one is issued only when needed. The watch
    /// keeps the newest `issuedAt`, whichever way it came.
    private static func directRoute(have: String?, refresh: Bool) -> [String: Any] {
        guard let connection = PolythLinkRuntime.shared.currentConnectionID else { return ["error": "needs-pairing"] }
        let server = serverKey(connection)
        if have == server && !refresh { return ["server": server, "keep": true] }
        do {
            let answer = try PolythLinkRuntime.shared.request(
                method: "POST", path: "/api/tunnel/companion", contentType: "application/json", body: Data("{}".utf8)
            )
            // An older server has no such route, and a phone without chat
            // access gets no token: relay only. A server that is starting or
            // in trouble has said nothing about it yet.
            if answer.status == 403 || answer.status == 404 { return ["server": server] }
            guard answer.status == 200,
                  let object = try JSONSerialization.jsonObject(with: answer.body) as? [String: Any] else {
                return ["error": "server-unavailable"]
            }
            // Without a public origin there is nothing to reach directly.
            guard let origin = object["origin"] as? String, let url = URL(string: origin), url.scheme == "https",
                  let token = object["token"] as? String, token.hasPrefix("pwc_"), token.count <= 128 else {
                return ["server": server]
            }
            return ["server": server, "origin": origin, "token": token, "issuedAt": now()]
        } catch let failure as PolythLinkRequestError {
            return ["error": failure.code]
        } catch {
            return ["error": "transport-protocol-error"]
        }
    }

    /// An opaque name of one paired server: the watch compares it, never
    /// learns the connection id.
    private static func serverKey(_ connection: String) -> String {
        SHA256.hash(data: Data("polyth-watch-server\u{0}\(connection)".utf8))
            .prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    // MARK: Relay

    private static func exchange(method: String, path: String, contentType: String?, body: Data?) -> [String: Any] {
        do {
            let answer = try PolythLinkRuntime.shared.request(method: method, path: path, contentType: contentType, body: body)
            guard answer.body.count <= maximumReplyBytes else { return ["error": "response-too-large"] }
            return ["status": answer.status, "body": answer.body]
        } catch let failure as PolythLinkRequestError {
            return ["error": failure.code]
        } catch {
            return ["error": "transport-protocol-error"]
        }
    }

    /// A transcript may be ready after the watch app left the foreground; then
    /// it is queued and arrives when the app is opened again.
    private static func deliver(_ message: [String: Any], to session: WCSession) {
        guard session.activationState == .activated else { return }
        if session.isReachable {
            session.sendMessage(message, replyHandler: nil) { _ in
                session.transferUserInfo(message)
            }
        } else {
            session.transferUserInfo(message)
        }
    }

    private static func relayed(_ path: String) -> Bool {
        guard path.hasPrefix(pathPrefix), path.utf8.count <= 1024, !path.contains("..") else { return false }
        return path.unicodeScalars.allSatisfy { $0.isASCII && $0.value > 0x20 && $0.value != 0x7f }
    }

    /// `GET /api/notifications/<uuid>`: the signed-in person's own inbox row.
    private static func notificationRead(_ path: String) -> Bool {
        let prefix = "/api/notifications/"
        guard path.hasPrefix(prefix) else { return false }
        let id = String(path.dropFirst(prefix.count))
        return id.count == 36 && UUID(uuidString: id) != nil
    }

    private static func languageTag(_ value: String) -> Bool {
        guard (2...12).contains(value.count) else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            scalar.isASCII && (CharacterSet.alphanumerics.contains(scalar) || scalar == "-")
        }
    }

    // MARK: Replies and background time

    /// One reply to the watch, in time: it waits 25 s and then takes this
    /// phone for silent, although only the server is slow or gone.
    private final class Reply: @unchecked Sendable {
        private let lock = NSLock()
        private var handler: (([String: Any]) -> Void)?

        var awaited: Bool {
            lock.lock()
            defer { lock.unlock() }
            return handler != nil
        }

        init(_ handler: @escaping ([String: Any]) -> Void) {
            self.handler = handler
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 20) { [weak self] in
                self?.give(["error": "connect-timeout"])
            }
        }

        /// False when the watch has had its reply already.
        @discardableResult
        func give(_ answer: [String: Any]) -> Bool {
            lock.lock()
            let waiting = handler
            handler = nil
            lock.unlock()
            waiting?(answer)
            return waiting != nil
        }
    }

    /// The watch may wake this app in the background; keep it running until
    /// the server answered instead of being suspended mid-request.
    private final class BackgroundTime {
        private let lock = NSLock()
        private var identifier = UIBackgroundTaskIdentifier.invalid

        init() {
            let given = UIApplication.shared.beginBackgroundTask(withName: "polyth-watch-relay") { [weak self] in self?.end() }
            lock.lock()
            identifier = given
            lock.unlock()
        }

        func end() {
            lock.lock()
            let given = identifier
            identifier = .invalid
            lock.unlock()
            if given != .invalid { UIApplication.shared.endBackgroundTask(given) }
        }
    }

    private static func beginBackground() -> BackgroundTime { BackgroundTime() }

    private static func endBackground(_ time: BackgroundTime) { time.end() }
}
