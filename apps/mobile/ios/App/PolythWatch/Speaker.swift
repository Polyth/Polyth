import AVFoundation
import NaturalLanguage
import Observation

/// Reads an answer aloud, in the language it is written in.
@MainActor
@Observable
final class Speaker: NSObject {
    /// What is being read, by the id its page gave.
    private(set) var reading: String?

    @ObservationIgnored private let synthesizer = AVSpeechSynthesizer()

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    /// Starts reading, or stops when it already reads this.
    func toggle(_ id: String, _ text: String) {
        let stops = reading == id
        stop()
        if !stops { read(id, text) }
    }

    func read(_ id: String, _ text: String) {
        stop()
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return }
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: .duckOthers)
        try? AVAudioSession.sharedInstance().setActive(true)
        let utterance = AVSpeechUtterance(string: String(words.prefix(6000)))
        utterance.voice = Self.voice(for: words)
        reading = id
        synthesizer.speak(utterance)
    }

    func stop() {
        guard reading != nil else { return }
        reading = nil
        synthesizer.stopSpeaking(at: .immediate)
    }

    private static func voice(for text: String) -> AVSpeechSynthesisVoice? {
        let recognizer = NLLanguageRecognizer()
        recognizer.processString(String(text.prefix(600)))
        let language = recognizer.dominantLanguage?.rawValue ?? WatchLanguage.code
        let voices = AVSpeechSynthesisVoice.speechVoices().filter { $0.language.lowercased().hasPrefix(language.prefix(2).lowercased()) }
        return voices.max { $0.quality.rawValue < $1.quality.rawValue } ?? AVSpeechSynthesisVoice(language: language)
    }

    private func ended() {
        // Stopped to read something else: that one goes on.
        guard !synthesizer.isSpeaking else { return }
        reading = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

extension Speaker: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { MainActor.assumeIsolated { self.ended() } }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { MainActor.assumeIsolated { self.ended() } }
    }
}
