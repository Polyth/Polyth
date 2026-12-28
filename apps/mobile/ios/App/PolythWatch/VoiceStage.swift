import SwiftUI

/// The screen one talks to. It listens as soon as it opens; a tap anywhere
/// ends the recording, then the words are there to send, to add to or to
/// change.
struct VoiceStage: View {
    @Environment(AppModel.self) private var app

    /// Whom the words are for.
    let title: String
    let send: String
    /// Words that went out are not asked about again (a setting); an answer to
    /// a question always waits for a look.
    let atOnce: Bool
    let done: (_ words: String, _ spoken: Bool) -> Void
    let close: () -> Void

    @State private var model: TalkModel
    @State private var spoken = false

    init(
        title: String, words: String = "", send: String, atOnce: Bool = false, link: WatchLink,
        done: @escaping (_ words: String, _ spoken: Bool) -> Void, close: @escaping () -> Void
    ) {
        self.title = title
        self.send = send
        self.atOnce = atOnce
        self.done = done
        self.close = close
        model = TalkModel(link: link, words: words)
    }

    var body: some View {
        NavigationStack {
            page
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .backdrop(Theme.violet)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(action: close) { Image(systemName: "xmark").foregroundStyle(.white) }
                            .tint(Theme.quiet)
                            .accessibilityLabel(tr("Close"))
                    }
                    if model.stage == .listening {
                        ToolbarItem(placement: .topBarTrailing) {
                            TextFieldLink(prompt: Text(tr("Message"))) {
                                Image(systemName: "keyboard").foregroundStyle(.white)
                            } onSubmit: { words in
                                model.use(words)
                            }
                            .tint(Theme.quiet)
                            .accessibilityLabel(tr("Type instead"))
                        }
                    }
                }
        }
        .onAppear { if model.stage == .listening { listen() } }
        .onDisappear { model.close() }
        .onChange(of: model.voice.ended) { _, ended in if ended { model.finish() } }
        .onChange(of: model.stage) { before, now in
            if before == .writing, now == .draft {
                spoken = true
                if atOnce { finish() }
            }
        }
    }

    @ViewBuilder
    private var page: some View {
        switch model.stage {
        case .listening: listening
        case .writing: writing
        case .draft: draft
        case .silent:
            note("ear.trianglebadge.exclamationmark", tr("Nothing was heard"), tr("Speak closer to the watch and try again."), again: listen)
        case .notAllowed:
            note("mic.slash.fill", tr("The microphone is off"), tr("Allow it for Polyth in the watch's Settings, under Privacy & Security."), again: listen)
        case .failed(let trouble):
            note(trouble.symbol, trouble.title, trouble == .noDictation ? trouble.advice : tr("Your recording is kept: nothing has to be said again."), again: model.write)
        }
    }

    private var listening: some View {
        Button(action: model.finish) {
            VStack(spacing: 8) {
                Text(title)
                    .font(.system(.footnote, design: .rounded, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Orb(size: 92, symbol: "waveform", mood: .listening, level: model.voice.level)
                Spacer(minLength: 0)
                VStack(spacing: 1) {
                    Text(clock)
                        .font(.system(.body, design: .rounded, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(left <= 10 ? Theme.amber : .white)
                    Text(tr("Tap when you are done"))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .oneLine()
                }
                // Between the round corners.
                .padding(.horizontal, 18)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .doubleTap()
        .accessibilityLabel(tr("Listening. Tap when you are done."))
    }

    private var left: Double { Voice.longest - model.voice.seconds }

    /// How long it listens; near the end, how much is left.
    private var clock: String {
        let seconds = Int(left <= 10 ? max(0, left.rounded(.up)) : model.voice.seconds)
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }

    private var writing: some View {
        VStack(spacing: 14) {
            Orb(size: 74, symbol: "ellipsis", mood: .thinking)
            Text(tr("Writing it down…"))
                .font(.system(.footnote, design: .rounded, weight: .semibold))
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private var draft: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text(title)
                    .font(.system(.footnote, design: .rounded, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 4)
                // A tap on the words opens them for a change.
                TextField(tr("Message"), text: $model.text, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.body)
                    .card(Theme.accent)
                Button { finish() } label: {
                    Label(send, systemImage: "arrow.up")
                }
                .buttonStyle(.pill(.filled(Theme.accent)))
                .doubleTap()
                .disabled(empty)
                if app.home.can.dictate {
                    Button(action: listen) {
                        Label(tr("Say more"), systemImage: "mic.fill")
                    }
                    .buttonStyle(.pill())
                }
            }
            .padding(.horizontal, 4)
        }
    }

    private var empty: Bool { model.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private func note(_ symbol: String, _ title: String, _ detail: String, again: @escaping () -> Void) -> some View {
        ScrollView {
            VStack(spacing: 8) {
                EmptyNote(symbol: symbol, title: title, detail: detail)
                Button(tr("Try again"), action: again)
                    .buttonStyle(.pill(.filled(Theme.accent)))
                    .doubleTap()
                TextFieldLink(prompt: Text(tr("Message"))) {
                    Label(tr("Type instead"), systemImage: "keyboard")
                } onSubmit: { words in
                    model.use(words)
                }
                .buttonStyle(.pill())
            }
            .padding(.horizontal, 4)
        }
    }

    private func listen() {
        app.speaker.stop()
        model.listen(endsAfterPause: app.preferences.endsAfterPause)
    }

    private func finish() {
        guard !empty else { return }
        done(model.text, spoken)
    }
}
