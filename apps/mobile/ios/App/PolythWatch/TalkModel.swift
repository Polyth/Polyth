import Foundation
import Observation

/// Turns speech into words: listens, lets the server write it down and holds
/// the text until the person sends it.
@MainActor
@Observable
final class TalkModel {
    enum Stage: Equatable {
        case listening
        /// The server writes it down.
        case writing
        case draft
        /// Nothing was heard.
        case silent
        /// The person has not allowed the microphone.
        case notAllowed
        case failed(Trouble)
    }

    private(set) var stage: Stage
    var text: String
    let voice = Voice()

    @ObservationIgnored private let link: WatchLink
    @ObservationIgnored private var recording: URL?
    @ObservationIgnored private var work: Task<Void, Never>?

    /// With words the page opens on them, without it listens at once.
    init(link: WatchLink, words: String = "") {
        self.link = link
        text = words
        stage = words.isEmpty ? .listening : .draft
    }

    func listen(endsAfterPause: Bool) {
        work?.cancel()
        stage = .listening
        voice.stopsAfterPause = endsAfterPause
        Haptic.start.play()
        work = Task {
            do {
                try await voice.begin()
            } catch Voice.Refusal.notAllowed {
                stage = .notAllowed
            } catch {
                stage = .failed(.unavailable)
            }
        }
    }

    func finish() {
        guard stage == .listening, voice.recording else { return }
        let file = voice.finish()
        Haptic.stop.play()
        guard let file else {
            stage = text.isEmpty ? .silent : .draft
            return
        }
        recording = file
        write()
    }

    /// Lets the server write the last recording down, again after a failure:
    /// nothing has to be said twice.
    func write() {
        guard let recording else { return }
        work?.cancel()
        stage = .writing
        work = Task {
            do {
                let words = try await transcript(of: recording)
                guard !Task.isCancelled else { return }
                self.recording = nil
                voice.forget()
                if words.isEmpty {
                    stage = text.isEmpty ? .silent : .draft
                } else {
                    text = text.isEmpty ? words : "\(text) \(words)"
                    stage = .draft
                }
            } catch {
                guard !Task.isCancelled else { return }
                stage = .failed(Trouble(error))
                Haptic.failed.play()
            }
        }
    }

    /// A wrist that goes down cuts the request off: it is sent once more by
    /// itself before that counts as a failure.
    private func transcript(of recording: URL) async throws -> String {
        do {
            return try await link.transcribe(recording)
        } catch let trouble as Trouble where trouble.passes && !Task.isCancelled {
            await link.nudge.wait(1)
            return try await link.transcribe(recording)
        }
    }

    /// Typed words take the place of the recording.
    func use(_ words: String) {
        close()
        text = text.isEmpty ? words : "\(text) \(words)"
        stage = .draft
    }

    func close() {
        work?.cancel()
        voice.cancel()
    }
}
