import Foundation

/// The paired iPhone as the watch sees it. `WatchPhone` is the real one.
@MainActor
protocol PhoneLine: AnyObject {
    var news: ((PhoneNews) -> Void)? { get set }
    /// The session with the iPhone is up; the rest means something only then.
    var ready: Bool { get }
    /// The iPhone answers a message right now.
    var reachable: Bool { get }
    /// Polyth is installed on it.
    var appInstalled: Bool { get }
    /// It was restarted and must be unlocked once.
    var locked: Bool { get }
    /// What Polyth on the iPhone last said about itself.
    var context: [String: Any] { get }

    func start()
    /// Sends a message and waits for the reply; `NoAnswer` when none comes.
    func ask(_ message: [String: Any], within seconds: Double) async throws -> [String: Any]
    /// Leaves a note that the iPhone gets even if it is out of reach now.
    func leave(_ note: [String: Any])
    /// Says what the watch has now; only the newest state is kept.
    func tell(_ state: [String: Any])
    /// Hands over a recording and waits for its text.
    func transcribe(_ recording: URL, within seconds: Double) async throws -> [String: Any]
}

enum PhoneNews {
    /// The session is up.
    case ready
    /// The iPhone came near or left.
    case reach
    case context([String: Any])
    case note([String: Any])
}
