import Foundation
import Observation

/// How the person likes to talk to Polyth from the wrist.
@MainActor
@Observable
final class Preferences {
    /// Spoken words go out without a look at them first.
    var sendsAtOnce: Bool { didSet { store.set(sendsAtOnce, forKey: Key.sendsAtOnce) } }
    /// A recording ends by itself after a pause, for hands that are busy.
    var endsAfterPause: Bool { didSet { store.set(endsAfterPause, forKey: Key.endsAfterPause) } }
    /// The answer to spoken words is read aloud.
    var readsAnswers: Bool { didSet { store.set(readsAnswers, forKey: Key.readsAnswers) } }
    /// Where the last new chat was started.
    var project: String? { didSet { store.set(project, forKey: Key.project) } }

    @ObservationIgnored private let store = UserDefaults.standard

    private enum Key {
        static let sendsAtOnce = "voice.sendsAtOnce"
        static let endsAfterPause = "voice.endsAfterPause"
        static let readsAnswers = "voice.readsAnswers"
        static let project = "newChat.project"
    }

    init() {
        let store = UserDefaults.standard
        sendsAtOnce = store.bool(forKey: Key.sendsAtOnce)
        endsAfterPause = store.bool(forKey: Key.endsAfterPause)
        readsAnswers = store.bool(forKey: Key.readsAnswers)
        project = store.string(forKey: Key.project)
    }
}
