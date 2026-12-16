import Foundation
import WatchConnectivity

/// Why the watch could not get an answer. Each case maps to one sentence the
/// person can act on (`WatchProblem`).
enum WatchLinkError: Error, Equatable {
    /// The iPhone is out of range, off, or could not wake Polyth.
    case phoneUnreachable
    /// Neither the server (directly) nor the iPhone answered.
    case offline
    /// Polyth on the iPhone is not connected to any server yet.
    case needsPairing
    /// The phone reached no server (the link's own error code).
    case transport(String)
    /// The server answered with this HTTP status.
    case server(Int)
    /// The answer was not what this version of the watch app reads.
    case invalid
}

/// How the watch reaches the server. When the server has a public HTTPS
/// origin, the paired iPhone hands the watch that origin and a token issued
/// for it (`WatchDirect`), and the watch talks to the server itself over
/// Wi-Fi or cellular. Otherwise, or when that route does not answer, it asks
/// Polyth on the iPhone, which relays `/api/watch/*` over Polyth Link
/// (`PolythWatchBridge`).
final class WatchLink: NSObject, WCSessionDelegate {
    static let shared = WatchLink()

    private let lock = NSLock()
    private var transcripts: [String: CheckedContinuation<String, Error>] = [:]
    private var transfers: [ObjectIdentifier: String] = [:]
    private let direct = WatchDirect.shared
    /// When the watch last asked the iPhone for its route.
    private var routeAskedAt: Date?
    private var routeAsking = false

    func start() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    // MARK: Requests

    func get<Answer: Decodable>(_ path: String, as type: Answer.Type = Answer.self) async throws -> Answer {
        try decode(await exchange("GET", path, body: nil))
    }

    func post<Body: Encodable, Answer: Decodable>(_ path: String, _ body: Body, as type: Answer.Type = Answer.self) async throws -> Answer {
        try decode(await exchange("POST", path, body: JSONEncoder().encode(body)))
    }

    private func decode<Answer: Decodable>(_ data: Data) throws -> Answer {
        do {
            return try JSONDecoder().decode(Answer.self, from: data)
        } catch {
            throw WatchLinkError.invalid
        }
    }

    private func exchange(_ method: String, _ path: String, body: Data?) async throws -> Data {
        var directFailed = false
        if let route = direct.route {
            do {
                return try await direct.exchange(route, method: method, path: path, contentType: body == nil ? nil : "application/json", body: body)
            } catch DirectFailure.status(let status) {
                throw WatchLinkError.server(status)
            } catch DirectFailure.refused {
                // Revoked, replaced or from another server: ask for a new one.
                direct.forget()
                Task { await self.refreshRoute(force: true) }
            } catch {
                directFailed = true
            }
        }
        // A send or a new chat carries its key, so a request the server may
        // already have taken lands once through the iPhone too.
        do {
            return try await relay(method, path, body: body)
        } catch WatchLinkError.phoneUnreachable where directFailed {
            throw WatchLinkError.offline
        }
    }

    private func relay(_ method: String, _ path: String, body: Data?) async throws -> Data {
        let session = try await activeSession()
        guard session.isReachable else { throw WatchLinkError.phoneUnreachable }
        var message: [String: Any] = ["op": "request", "method": method, "path": path]
        if let body { message["body"] = body }
        let outgoing = message
        let reply: [String: Any] = try await withCheckedThrowingContinuation { continuation in
            session.sendMessage(outgoing, replyHandler: { answer in
                continuation.resume(returning: answer)
            }, errorHandler: { _ in
                continuation.resume(throwing: WatchLinkError.phoneUnreachable)
            })
        }
        return try Self.body(of: reply)
    }

    private static func body(of reply: [String: Any]) throws -> Data {
        if let code = reply["error"] as? String {
            throw code == "needs-pairing" ? WatchLinkError.needsPairing : WatchLinkError.transport(code)
        }
        guard let status = reply["status"] as? Int, let data = reply["body"] as? Data else {
            throw WatchLinkError.invalid
        }
        guard (200..<300).contains(status) else { throw WatchLinkError.server(status) }
        return data
    }

    /// The session activates within a moment of launch; a request made in that
    /// moment waits for it instead of failing.
    private func activeSession() async throws -> WCSession {
        guard WCSession.isSupported() else { throw WatchLinkError.phoneUnreachable }
        let session = WCSession.default
        for _ in 0..<30 where session.activationState != .activated {
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        guard session.activationState == .activated else { throw WatchLinkError.phoneUnreachable }
        return session
    }

    // MARK: Direct route

    /// Asks the iPhone which server it uses and, when that server has a
    /// public origin, for a token of the watch's own. The phone answers
    /// `keep` while the watch already holds the token of its current server,
    /// so a token is replaced only when the server changed or the old one was
    /// refused. At most once every five minutes unless `force`.
    func refreshRoute(force: Bool = false) async {
        guard let session = try? await activeSession(), session.isReachable, claimRouteAsk(force: force) else { return }
        defer { releaseRouteAsk() }
        var message: [String: Any] = ["op": "direct", "refresh": force]
        if let server = direct.route?.server { message["have"] = server }
        let outgoing = message
        let reply: [String: Any]? = await withCheckedContinuation { continuation in
            session.sendMessage(outgoing, replyHandler: { answer in
                continuation.resume(returning: answer)
            }, errorHandler: { _ in
                continuation.resume(returning: nil)
            })
        }
        guard let reply else { return }
        if let code = reply["error"] as? String {
            // The iPhone left its server or lost its pairing: so does the watch.
            if code == "needs-pairing" || code == "device-revoked" { direct.forget() }
            return
        }
        guard let server = reply["server"] as? String, !server.isEmpty else { return }
        if reply["keep"] as? Bool == true, direct.route?.server == server { return }
        guard let raw = reply["origin"] as? String, let origin = URL(string: raw), origin.scheme == "https",
              let token = reply["token"] as? String, token.hasPrefix("pwc_"), token.count <= 128 else {
            // This server has no public origin: the iPhone relays everything.
            direct.forget()
            return
        }
        direct.store(DirectRoute(server: server, origin: origin, token: token))
    }

    /// One question at a time, and not again within five minutes.
    private func claimRouteAsk(force: Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let recent = routeAskedAt.map { Date().timeIntervalSince($0) < 300 } ?? false
        if routeAsking || (recent && !force) { return false }
        routeAsking = true
        routeAskedAt = Date()
        return true
    }

    private func releaseRouteAsk() {
        lock.lock()
        routeAsking = false
        lock.unlock()
    }

    // MARK: Dictation

    private struct Transcript: Decodable {
        let text: String
    }

    /// Sends one recording to the server and waits for its text: directly
    /// when the watch has a route, otherwise through the phone, where the
    /// file travels as a transfer because a recording is larger than an
    /// interactive message may be.
    func transcribe(_ file: URL) async throws -> String {
        var directFailed = false
        if let route = direct.route, let audio = try? Data(contentsOf: file, options: .mappedIfSafe) {
            do {
                let data = try await direct.exchange(route, method: "POST", path: "/api/watch/transcribe", contentType: "audio/wav", body: audio, timeout: 60)
                let transcript: Transcript = try decode(data)
                return transcript.text
            } catch DirectFailure.status(let status) {
                throw WatchLinkError.server(status)
            } catch DirectFailure.refused {
                direct.forget()
                Task { await self.refreshRoute(force: true) }
            } catch let failure as WatchLinkError {
                throw failure
            } catch {
                directFailed = true
            }
        }
        do {
            return try await transcribeOverPhone(file)
        } catch WatchLinkError.phoneUnreachable where directFailed {
            throw WatchLinkError.offline
        }
    }

    private func transcribeOverPhone(_ file: URL) async throws -> String {
        let session = try await activeSession()
        guard session.isReachable else { throw WatchLinkError.phoneUnreachable }
        let id = UUID().uuidString
        let metadata: [String: Any] = ["op": "transcribe", "id": id, "contentType": "audio/wav"]
        return try await withCheckedThrowingContinuation { continuation in
            lock.lock()
            transcripts[id] = continuation
            let transfer = session.transferFile(file, metadata: metadata)
            transfers[ObjectIdentifier(transfer)] = id
            lock.unlock()
            DispatchQueue.global().asyncAfter(deadline: .now() + 90) { [weak self] in
                self?.finish(id, .failure(WatchLinkError.phoneUnreachable))
            }
        }
    }

    private func finish(_ id: String, _ result: Result<String, Error>) {
        lock.lock()
        let continuation = transcripts.removeValue(forKey: id)
        lock.unlock()
        continuation?.resume(with: result)
    }

    private func receive(_ message: [String: Any]) {
        guard message["op"] as? String == "transcript", let id = message["id"] as? String else { return }
        do {
            let transcript: Transcript = try decode(try Self.body(of: message))
            finish(id, .success(transcript.text))
        } catch {
            finish(id, .failure(error))
        }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {}

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        receive(message)
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        receive(userInfo)
    }

    func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?) {
        lock.lock()
        let id = transfers.removeValue(forKey: ObjectIdentifier(fileTransfer))
        lock.unlock()
        // A delivered file is answered by a `transcript` message; only a
        // transfer that never left the watch ends the wait here.
        if let id, error != nil { finish(id, .failure(WatchLinkError.phoneUnreachable)) }
    }
}
