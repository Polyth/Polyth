import SwiftUI

/// One message: the person's in a bubble, the agent's as plain text over the
/// whole width, which reads best on a wrist.
struct MessageView: View, Equatable {
    let message: Message
    let chat: String

    var body: some View {
        switch message.role {
        case .user:
            VStack(alignment: .leading, spacing: 6) {
                Bubble(text: message.text ?? "", files: message.files)
                if message.truncated { readAll }
            }
        case .assistant:
            VStack(alignment: .leading, spacing: 8) {
                if message.aside {
                    Text(Inline.text(message.blocks.map(\.text).joined(separator: " ")))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                } else {
                    BlocksView(blocks: message.blocks).equatable()
                }
                if message.truncated && !message.live { readAll }
            }
            .padding(.horizontal, 4)
        }
    }

    private var readAll: some View {
        NavigationLink(value: Route.message(chat: chat, seq: message.seq)) {
            Label(tr("Read all"), systemImage: "text.alignleft")
        }
        .buttonStyle(.pill())
    }
}

/// The person's own words.
struct Bubble: View {
    let text: String
    var files = 0

    var body: some View {
        HStack(spacing: 0) {
            Spacer(minLength: 22)
            VStack(alignment: .leading, spacing: 3) {
                if !text.isEmpty { Text(text).font(.callout) }
                if files > 0 {
                    Label(tr("%lld files", files), systemImage: "paperclip").font(.caption2).foregroundStyle(.white.opacity(0.8))
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Theme.accent.opacity(0.85)))
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(tr("You: %@", text))
    }
}

/// Words on their way: sent, waiting for a connection, or refused.
struct LetterLine: View {
    @Environment(AppModel.self) private var app
    let letter: Outbox.Letter

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            Bubble(text: letter.text).opacity(letter.state == .sent ? 1 : 0.7)
            switch letter.state {
            case .sending:
                note("arrow.up.circle", tr("Sending…"))
            case .sent:
                note("checkmark.circle", tr("Sent"))
            case .waiting(let trouble):
                note("clock", trouble == .phoneAway || trouble == .offline ? tr("Will be sent when there is a connection") : trouble.title)
                discard
            case .failed(let trouble):
                note("exclamationmark.circle.fill", trouble == .offline ? tr("Not sent") : trouble.title).foregroundStyle(Theme.red)
                HStack(spacing: 6) {
                    discard
                    Button(tr("Send again")) { app.outbox.retry(letter.id) }.buttonStyle(.pill(.filled(Theme.accent)))
                }
                .oneLine()
            }
        }
    }

    private var discard: some View {
        Button(tr("Delete")) { app.outbox.discard(letter.id) }.buttonStyle(.pill())
    }

    private func note(_ symbol: String, _ words: String) -> some View {
        Label(words, systemImage: symbol)
            .font(.caption2)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.trailing)
    }
}

/// Words that wait until the running work is done.
struct QueuedLine: View {
    let queued: Queued

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            Bubble(text: queued.text).opacity(0.7)
            Label(tr("Next in line"), systemImage: "clock").font(.caption2).foregroundStyle(.secondary)
        }
    }
}
