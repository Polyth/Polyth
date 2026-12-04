import Foundation
import WatchConnectivity

/// Why the watch could not get an answer. Each case maps to one sentence the
/// person can act on (`WatchProblem`).
enum WatchLinkError: Error, Equatable {
    /// The iPhone is out of range, off, or could not wake Polyth.
    case phoneUnreachable
    /// Polyth on the iPhone is not connected to any server yet.
    case needsPairing
    /// The phone reached no server (the link's own error code).
    case transport(String)
    /// The server answered with this HTTP status.
    case server(Int)
    /// The answer was not what this version of the watch app reads.
    case invalid
}

/// The watch's only way out: it asks Polyth on the paired iPhone, which
/// relays `/api/watch/*` to the server over Polyth Link (`PolythWatchBridge`).
/// Nothing about the server, its address or a credential is stored here.
final class WatchLink: NSObject, WCSessionDelegate {
    static let shared = WatchLink()

    private let lock = NSLock()
    private var transcripts: [String: CheckedContinuation<String, Error>] = [:]
    private var transfers: [ObjectIdentifier: String] = [:]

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

    // MARK: Dictation

    private struct Transcript: Decodable {
        let text: String
    }

    /// Sends one recording to the phone and waits for the server's text. The
    /// file travels as a transfer, because a recording is larger than an
    /// interactive message may be.
    func transcribe(_ file: URL) async throws -> String {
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
