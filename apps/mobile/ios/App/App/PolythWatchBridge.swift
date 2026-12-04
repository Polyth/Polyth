import Foundation
import UIKit
import WatchConnectivity

/// Relays the Apple Watch app's requests to the Polyth server this phone is
/// paired with.
///
/// The watch has no route of its own: watchOS allows neither the link's QUIC
/// transport nor a second device identity there, so the watch asks the phone
/// over WatchConnectivity and the phone answers through `PolythLinkRuntime`,
/// as the paired device it already is. Only `/api/watch/*` is relayed, plus
/// the read of one notification (to open the chat a tapped notification is
/// about), and the watch never receives the device identity, a token or
/// another route.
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

    private let queue = DispatchQueue(label: "com.polyth.mobile.watch-relay", qos: .userInitiated, attributes: .concurrent)

    @objc static func start() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = shared
        session.activate()
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {}

    func sessionDidBecomeInactive(_ session: WCSession) {}

    func sessionDidDeactivate(_ session: WCSession) {
        // The person switched to another watch: listen to that one.
        session.activate()
    }

    /// `{op: "request", method, path, body?}` answers `{status, body}` or
    /// `{error}`. The watch is waiting on this reply with the app in front.
    func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        guard message["op"] as? String == "request",
              let method = message["method"] as? String, method == "GET" || method == "POST",
              let path = message["path"] as? String,
              Self.relayed(path) || (method == "GET" && Self.notificationRead(path)) else {
            replyHandler(["error": "request-denied"])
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
            replyHandler(answer)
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

    // MARK: Background time

    /// The watch may wake this app in the background; keep it running until
    /// the server answered instead of being suspended mid-request.
    private static func beginBackground() -> UIBackgroundTaskIdentifier {
        var identifier = UIBackgroundTaskIdentifier.invalid
        identifier = UIApplication.shared.beginBackgroundTask(withName: "polyth-watch-relay") {
            UIApplication.shared.endBackgroundTask(identifier)
        }
        return identifier
    }

    private static func endBackground(_ identifier: UIBackgroundTaskIdentifier) {
        guard identifier != .invalid else { return }
        UIApplication.shared.endBackgroundTask(identifier)
    }
}
