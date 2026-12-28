import SwiftUI

/// The questions of one request, answered together: picks and own words.
struct QuestionPage: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let request: Request
    let chat: String

    @State private var picked: [String: [String]] = [:]
    @State private var words: [String: String] = [:]
    /// The question one speaks an answer to now.
    @State private var speaking: Question?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(request.questions) { question in
                        section(question)
                    }
                    VStack(spacing: 6) {
                        Button(tr("Send")) {
                            app.desk.reply(request, in: chat, answers)
                            dismiss()
                        }
                        .buttonStyle(.pill(.filled(Theme.accent)))
                        .doubleTap()
                        .disabled(!ready)
                        Button(tr("Don't answer")) {
                            app.desk.deny(request, in: chat)
                            dismiss()
                        }
                        .buttonStyle(.pill())
                    }
                }
                .padding(.horizontal, 4)
            }
            .pageStyle(Theme.amber)
            .toolbar { CloseItem { dismiss() } }
        }
        .fullScreenCover(item: $speaking) { question in
            VoiceStage(title: tr("Your answer"), words: words[question.id] ?? "", send: tr("Use"), link: app.link) { text, _ in
                write(text, to: question)
                speaking = nil
            } close: {
                speaking = nil
            }
        }
    }

    private func section(_ question: Question) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let title = question.title {
                Text(title).font(.caption2.weight(.semibold)).foregroundStyle(Theme.amber)
            }
            Text(Inline.text(question.text)).font(.system(.callout, design: .rounded, weight: .semibold))
            if question.kind == .multi {
                Text(tr("Pick one or more")).font(.caption2).foregroundStyle(.secondary)
            }
            ForEach(question.options) { option in
                Button { pick(option, of: question) } label: {
                    HStack(spacing: 7) {
                        PickMark(on: picked[question.id]?.contains(option.value) ?? false, many: question.kind == .multi)
                        OptionWords(title: option.label, detail: option.detail)
                    }
                }
                .buttonStyle(.pill(leading: true))
            }
            if question.kind == .text || question.other { own(question) }
        }
    }

    @ViewBuilder
    private func own(_ question: Question) -> some View {
        if let text = words[question.id], !text.isEmpty {
            Button { speaking = question } label: { Text(text).font(.callout) }
                .buttonStyle(.touch)
                .card(Theme.accent)
        } else {
            HStack(spacing: 6) {
                if app.home.can.dictate {
                    Button { speaking = question } label: { Label(tr("Speak"), systemImage: "mic.fill") }
                        .buttonStyle(.pill())
                }
                TextFieldLink(prompt: Text(tr("Your answer"))) {
                    Label(tr("Type"), systemImage: "keyboard")
                } onSubmit: { text in
                    write(text, to: question)
                }
                .buttonStyle(.pill())
            }
            .oneLine()
        }
    }

    private func pick(_ option: Question.Option, of question: Question) {
        var values = picked[question.id] ?? []
        if let index = values.firstIndex(of: option.value) {
            values.remove(at: index)
        } else if question.kind == .multi {
            values.append(option.value)
        } else {
            values = [option.value]
            // One answer: a pick takes the place of own words.
            words[question.id] = nil
        }
        picked[question.id] = values
        Haptic.click.play()
    }

    private func write(_ text: String, to question: Question) {
        words[question.id] = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if question.kind == .single { picked[question.id] = nil }
    }

    private func answer(to question: Question) -> QuestionAnswer? {
        let own = words[question.id].flatMap { $0.isEmpty ? nil : $0 }
        let values = question.options.map(\.value).filter { picked[question.id]?.contains($0) ?? false }
        if question.kind == .multi {
            let all = values + [own].compactMap { $0 }
            return all.isEmpty ? nil : .many(all)
        }
        return (own ?? values.first).map(QuestionAnswer.one)
    }

    private var answers: [String: QuestionAnswer] {
        request.questions.reduce(into: [:]) { $0[$1.id] = answer(to: $1) }
    }

    private var ready: Bool { request.questions.allSatisfy { !$0.required || answer(to: $0) != nil } }
}
