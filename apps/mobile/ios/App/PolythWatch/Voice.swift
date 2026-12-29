import AVFoundation
import Observation

/// Records what the person says as 16 kHz mono PCM, the format every dictation
/// engine of the server reads without conversion.
@MainActor
@Observable
final class Voice {
    enum Refusal: Error {
        /// The person has not allowed the microphone.
        case notAllowed
        case busy
    }

    /// One recording; a longer thought is spoken in two.
    static let longest: TimeInterval = 55
    /// A shorter one is a slip of the finger.
    static let shortest: TimeInterval = 0.5

    private(set) var recording = false
    /// How loud it is now, 0...1.
    private(set) var level: Double = 0
    private(set) var seconds: TimeInterval = 0
    /// Ended by itself: the time is up, or the person has been quiet a while.
    private(set) var ended = false

    /// Finish after a pause, for hands that are busy.
    @ObservationIgnored var stopsAfterPause = false

    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var meter: Task<Void, Never>?
    @ObservationIgnored private var wanted = false
    @ObservationIgnored private var heard = false
    @ObservationIgnored private var quietSince: TimeInterval = 0

    #if DEBUG
    /// The demo has no microphone and must not ask for one.
    static var pretends = false
    #endif

    private var file: URL { FileManager.default.temporaryDirectory.appendingPathComponent("polyth-voice.wav") }

    func begin() async throws {
        guard !recording else { return }
        #if DEBUG
        if Self.pretends {
            recording = true
            level = 0.55
            seconds = 7
            return
        }
        #endif
        wanted = true
        guard await AVAudioApplication.requestRecordPermission() else {
            wanted = false
            throw Refusal.notAllowed
        }
        // The finger may have been lifted while the system asked.
        guard wanted else { return }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .default)
            try session.setActive(true)
            let recorder = try AVAudioRecorder(url: file, settings: [
                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false,
            ])
            recorder.isMeteringEnabled = true
            guard recorder.record(forDuration: Self.longest) else { throw Refusal.busy }
            self.recorder = recorder
        } catch {
            stop()
            throw Refusal.busy
        }
        recording = true
        ended = false
        heard = false
        quietSince = 0
        seconds = 0
        level = 0
        meter = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 70_000_000)
                self?.measure()
            }
        }
    }

    /// Ends the recording and hands it over, or nothing when it was too short.
    func finish() -> URL? {
        wanted = false
        guard recording, let recorder else { return nil }
        let length = max(seconds, recorder.currentTime)
        stop()
        return length >= Self.shortest ? file : nil
    }

    func cancel() {
        wanted = false
        stop()
        forget()
    }

    /// The recording is written down, or nobody wants it: nothing of it stays.
    func forget() { try? FileManager.default.removeItem(at: file) }

    private func measure() {
        guard recording, let recorder, !ended else { return }
        guard recorder.isRecording else {
            seconds = Self.longest
            level = 0
            ended = true
            return
        }
        seconds = recorder.currentTime
        recorder.updateMeters()
        // -50 dB is a quiet room, 0 dB full scale.
        level = min(1, max(0, (Double(recorder.averagePower(forChannel: 0)) + 50) / 50))
        if level > 0.45 {
            heard = true
            quietSince = seconds
        } else if stopsAfterPause, heard, level < 0.35, seconds - quietSince > 2.2 {
            ended = true
        }
    }

    private func stop() {
        meter?.cancel()
        meter = nil
        recorder?.stop()
        recorder = nil
        recording = false
        level = 0
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
