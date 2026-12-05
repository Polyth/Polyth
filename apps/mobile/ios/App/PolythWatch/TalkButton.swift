import AVFoundation
import SwiftUI
import WatchKit

/// Records one push-to-talk message as 16 kHz mono PCM, the format every
/// dictation engine of the server reads without conversion.
@MainActor
final class TalkRecorder: NSObject, ObservableObject {
    enum Failure: Error {
        case microphoneDenied
        case unavailable
    }

    /// One watch message; a longer thought belongs on the phone.
    static let maximumSeconds: TimeInterval = 55
    /// A shorter press is a slip of the finger, not a message.
    static let minimumSeconds: TimeInterval = 0.5

    @Published private(set) var recording = false
    /// Input loudness, 0...1, for the ring around the button.
    @Published private(set) var level: Double = 0
    @Published private(set) var seconds: TimeInterval = 0

    private var recorder: AVAudioRecorder?
    private var meter: Timer?
    /// The finger may lift while the microphone prompt is still up.
    private var wanted = false

    private var file: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("polyth-talk.wav")
    }

    func begin() async throws {
        guard !recording else { return }
        wanted = true
        let granted = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            AVAudioApplication.requestRecordPermission { allowed in
                continuation.resume(returning: allowed)
            }
        }
        guard granted else {
            wanted = false
            throw Failure.microphoneDenied
        }
        guard wanted else { return }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .default)
            try session.setActive(true)
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false,
            ]
            let recorder = try AVAudioRecorder(url: file, settings: settings)
            recorder.isMeteringEnabled = true
            guard recorder.record(forDuration: Self.maximumSeconds) else { throw Failure.unavailable }
            self.recorder = recorder
        } catch {
            wanted = false
            throw Failure.unavailable
        }
        recording = true
        seconds = 0
        level = 0
        meter = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.measure() }
        }
    }

    /// Stops and hands back the recording, or nothing when it was too short.
    func finish() -> URL? {
        wanted = false
        guard recording, let recorder else { return nil }
        let length = max(seconds, recorder.currentTime)
        stop()
        return length >= Self.minimumSeconds ? file : nil
    }

    func cancel() {
        wanted = false
        stop()
    }

    /// True once the recorder stopped by itself at the length limit.
    var reachedLimit: Bool {
        recording && recorder?.isRecording == false
    }

    private func measure() {
        guard recording, let recorder else { return }
        if recorder.isRecording {
            seconds = recorder.currentTime
            recorder.updateMeters()
            // -50 dB (a quiet room) ... 0 dB (full scale) onto 0...1.
            let decibels = Double(recorder.averagePower(forChannel: 0))
            level = min(1, max(0, (decibels + 50) / 50))
        } else {
            seconds = Self.maximumSeconds
            level = 0
        }
    }

    private func stop() {
        meter?.invalidate()
        meter = nil
        recorder?.stop()
        recorder = nil
        recording = false
        level = 0
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// Push to talk: hold to record and let go to finish, or tap once to start
/// and once more to finish. The recording becomes text on the server, with the
/// dictation engine the person chose there, and `onText` receives it.
struct TalkButton: View {
    var diameter: CGFloat = 56
    let onText: (String) -> Void

    private enum Stage: Equatable {
        case ready
        case recording
        case transcribing
        case failed(String)
    }

    @StateObject private var recorder = TalkRecorder()
    @State private var stage: Stage = .ready
    @State private var pressedAt: Date?
    /// Started with a tap: the next tap finishes it.
    @State private var latched = false

    var body: some View {
        VStack(spacing: 6) {
            caption
            button
        }
        .animation(.spring(response: 0.3, dampingFraction: 0.75), value: stage)
        .onChange(of: recorder.reachedLimit) { _, reached in
            if reached { complete() }
        }
        .onDisappear { recorder.cancel() }
    }

    @ViewBuilder private var caption: some View {
        switch stage {
        case .ready:
            EmptyView()
        case .recording:
            Text("\(Self.clock(recorder.seconds)) · \(latched ? "Tap to finish" : "Release to finish")")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
                .transition(.opacity)
        case .transcribing:
            Text("Transcribing…")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .transition(.opacity)
        case .failed(let reason):
            Text(reason)
                .font(.caption2)
                .foregroundStyle(.orange)
                .multilineTextAlignment(.center)
                .transition(.opacity)
        }
    }

    private var button: some View {
        ZStack {
            // The ring breathes with the voice, so the person sees it is heard.
            Circle()
                .fill(Color.accentColor.opacity(0.28))
                .frame(width: diameter, height: diameter)
                .scaleEffect(stage == .recording ? 1.15 + recorder.level * 0.55 : 1)
                .opacity(stage == .recording ? 1 : 0)
                .animation(.easeOut(duration: 0.12), value: recorder.level)
            Circle()
                .fill(stage == .recording ? Color.red : Color.accentColor)
                .frame(width: diameter, height: diameter)
            if stage == .transcribing {
                ProgressView()
                    .tint(.white)
            } else {
                Image(systemName: stage == .recording ? "waveform" : "mic.fill")
                    .font(.system(size: diameter * 0.42, weight: .semibold))
                    .foregroundStyle(.white)
            }
        }
        .scaleEffect(stage == .recording ? 1.08 : 1)
        .contentShape(Circle().inset(by: -8))
        .gesture(press)
        .accessibilityElement()
        .accessibilityLabel(stage == .recording ? "Finish recording" : "Talk")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { toggle() }
    }

    private var press: some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { _ in
                guard pressedAt == nil else { return }
                pressedAt = Date()
                if stage == .ready || isFailed { start() }
            }
            .onEnded { _ in
                let held = pressedAt.map { Date().timeIntervalSince($0) } ?? 0
                pressedAt = nil
                guard stage == .recording else { return }
                if latched {
                    complete()
                } else if held < 0.35 && recorder.seconds < 0.35 {
                    // A tap, not a hold: keep recording until the next tap.
                    latched = true
                } else {
                    complete()
                }
            }
    }

    private var isFailed: Bool {
        if case .failed = stage { return true }
        return false
    }

    /// VoiceOver has no "hold": one activation starts, the next finishes.
    private func toggle() {
        if stage == .recording {
            complete()
        } else if stage == .ready || isFailed {
            latched = true
            start(keepLatch: true)
        }
    }

    private func start(keepLatch: Bool = false) {
        if !keepLatch { latched = false }
        stage = .recording
        WKInterfaceDevice.current().play(.start)
        Task {
            do {
                try await recorder.begin()
                // The finger lifted while the microphone prompt was up.
                if !recorder.recording, stage == .recording { stage = .ready }
            } catch TalkRecorder.Failure.microphoneDenied {
                fail("Allow the microphone for Polyth in Settings.")
            } catch {
                fail("The microphone is busy.")
            }
        }
    }

    private func complete() {
        guard stage == .recording else { return }
        latched = false
        guard let file = recorder.finish() else {
            stage = .ready
            return
        }
        stage = .transcribing
        WKInterfaceDevice.current().play(.stop)
        Task {
            do {
                let text = try await WatchLink.shared.transcribe(file)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else {
                    fail("Didn't catch that.")
                    return
                }
                stage = .ready
                WKInterfaceDevice.current().play(.success)
                onText(text)
            } catch WatchLinkError.server(503) {
                fail("No dictation on the server. Use the keyboard.")
            } catch {
                fail(WatchProblem(error).title)
            }
        }
    }

    private func fail(_ reason: String) {
        recorder.cancel()
        latched = false
        stage = .failed(reason)
        WKInterfaceDevice.current().play(.failure)
        Task {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if stage == .failed(reason) { stage = .ready }
        }
    }

    private static func clock(_ seconds: TimeInterval) -> String {
        let whole = Int(seconds.rounded(.down))
        return "\(whole / 60):" + String(format: "%02d", whole % 60)
    }
}
