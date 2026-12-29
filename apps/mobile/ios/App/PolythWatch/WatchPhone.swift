import Foundation
import WatchConnectivity
import WatchKit

/// The paired iPhone over WatchConnectivity (`PolythWatchBridge` there).
@MainActor
final class WatchPhone: NSObject, PhoneLine {
    var news: ((PhoneNews) -> Void)?

    private let session: WCSession? = WCSession.isSupported() ? .default : nil
    /// Recordings on their way, by the id the iPhone answers with.
    private var recordings: [String: OneAnswer] = [:]
    /// Background time the system gave for data from the iPhone.
    private var held: [WKWatchConnectivityRefreshBackgroundTask] = []

    var ready: Bool { session?.activationState == .activated }
    var reachable: Bool { ready && session?.isReachable == true }
    var appInstalled: Bool { session?.isCompanionAppInstalled ?? false }
    var locked: Bool { session?.iOSDeviceNeedsUnlockAfterRebootForReachability ?? false }
    var context: [String: Any] { session?.receivedApplicationContext ?? [:] }

    func start() {
        session?.delegate = self
        session?.activate()
    }

    func ask(_ message: [String: Any], within seconds: Double) async throws -> [String: Any] {
        guard let session, reachable else { throw NoAnswer() }
        let answer = OneAnswer()
        return try await answer.wait(seconds) {
            session.sendMessage(message, replyHandler: { answer.give($0) }, errorHandler: { _ in answer.give(nil) })
        }
    }

    func leave(_ note: [String: Any]) {
        guard ready, let session else { return }
        // One note of a kind is enough, however long the iPhone is away.
        let waiting = session.outstandingUserInfoTransfers.contains { $0.userInfo["op"] as? String == note["op"] as? String }
        if !waiting { session.transferUserInfo(note) }
    }

    func tell(_ state: [String: Any]) {
        guard ready else { return }
        try? session?.updateApplicationContext(state)
    }

    func transcribe(_ recording: URL, within seconds: Double) async throws -> [String: Any] {
        guard let session, ready else { throw NoAnswer() }
        let id = UUID().uuidString
        let answer = OneAnswer()
        var transfer: WCSessionFileTransfer?
        recordings[id] = answer
        defer {
            recordings[id] = nil
            if transfer?.isTransferring == true { transfer?.cancel() }
        }
        return try await answer.wait(seconds) {
            // The system hands a file over when it suits it. A message has the
            // app on the iPhone running by then; what it says does not matter.
            if session.isReachable { session.sendMessage(["op": "wake"], replyHandler: { _ in }, errorHandler: { _ in }) }
            transfer = session.transferFile(recording, metadata: ["op": "transcribe", "id": id, "contentType": "audio/wav"])
        }
    }

    // MARK: Background time

    /// Keeps the app awake until everything the iPhone sent has arrived.
    func hold(_ task: WKWatchConnectivityRefreshBackgroundTask) {
        held.append(task)
        Task {
            for _ in 0..<40 where !held.isEmpty {
                if ready, session?.hasContentPending == false { break }
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
            let done = held
            held = []
            done.forEach { $0.setTaskCompletedWithSnapshot(false) }
        }
    }

    fileprivate func hear(_ message: [String: Any]) {
        if message["op"] as? String == "transcript", let id = message["id"] as? String {
            recordings[id]?.give(message)
        } else {
            news?(.note(message))
        }
    }

    fileprivate func lost(_ recording: String) { recordings[recording]?.give(nil) }
}

/// The system calls these on a queue of its own.
extension WatchPhone: WCSessionDelegate {
    nonisolated private func onMain(_ work: @escaping @MainActor () -> Void) {
        DispatchQueue.main.async { MainActor.assumeIsolated(work) }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        guard activationState == .activated else { return }
        onMain { self.news?(.ready) }
    }

    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        onMain { self.news?(.reach) }
    }

    nonisolated func sessionCompanionAppInstalledDidChange(_ session: WCSession) {
        onMain { self.news?(.reach) }
    }

    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        onMain { self.news?(.context(applicationContext)) }
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        onMain { self.hear(message) }
    }

    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        onMain { self.hear(userInfo) }
    }

    nonisolated func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?) {
        // A delivered recording is answered by a transcript; only one that
        // never left the watch ends the wait here.
        guard error != nil, let id = fileTransfer.file.metadata?["id"] as? String else { return }
        onMain { self.lost(id) }
    }
}

/// One reply that may come from any thread, too late or never.
private final class OneAnswer: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: CheckedContinuation<[String: Any], Error>?
    private var over = false

    /// Starts the work and waits; `NoAnswer` after `seconds`, or as soon as
    /// nobody wants the reply any more.
    func wait(_ seconds: Double, _ start: () -> Void) async throws -> [String: Any] {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                let late = over
                if !late { waiting = continuation }
                lock.unlock()
                guard !late else { return continuation.resume(throwing: NoAnswer()) }
                start()
                DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { [weak self] in self?.give(nil) }
            }
        } onCancel: {
            give(nil)
        }
    }

    func give(_ answer: [String: Any]?) {
        lock.lock()
        over = true
        let continuation = waiting
        waiting = nil
        lock.unlock()
        if let answer { continuation?.resume(returning: answer) } else { continuation?.resume(throwing: NoAnswer()) }
    }
}
