import SwiftUI

/// One chat: read the conversation, answer what it waits on, talk back.
struct ChatView: View {
    @StateObject private var model: ChatModel
    @State private var draft: Draft?

    init(chatID: String) {
        _model = StateObject(wrappedValue: ChatModel(chatID: chatID))
    }

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if model.older {
                        Button("Earlier messages") {
                            Task { await model.loadOlder() }
                        }
                        .font(.footnote)
                        .buttonStyle(.bordered)
                        .frame(maxWidth: .infinity)
                    }
                    ForEach(model.messages) { message in
                        MessageView(message: message)
                    }
                    ForEach(model.outgoing) { message in
                        OutgoingView(message: message, model: model)
                    }
                    if let request = model.request {
                        RequestCard(request: request, model: model)
                    } else if model.working {
                        WorkingLine()
                    }
                    if !model.loaded {
                        if let problem = model.problem {
                            ProblemView(problem: problem) { await model.load() }
                        } else {
                            ProgressView()
                                .frame(maxWidth: .infinity)
                                .padding(.top, 24)
                        }
                    }
                    Color.clear
                        .frame(height: 1)
                        .id(Self.end)
                }
                .padding(.horizontal, 4)
            }
            .defaultScrollAnchor(.bottom)
            .onChange(of: model.messages.last?.seq) { _, _ in
                withAnimation { reader.scrollTo(Self.end, anchor: .bottom) }
            }
            .onChange(of: model.outgoing.count) { _, _ in
                withAnimation { reader.scrollTo(Self.end, anchor: .bottom) }
            }
        }
        .safeAreaInset(edge: .bottom) {
            TalkBar { text in draft = Draft(text: text) }
        }
        .navigationTitle(model.chat?.title ?? "Chat")
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.follow() }
        .sheet(item: $draft) { draft in
            DraftSheet(text: draft.text, action: "Send") { text in
                Task { await model.send(text) }
            }
        }
    }

    private static let end = "end"
}

/// Text waiting for the person's "send": dictated or typed.
struct Draft: Identifiable {
    let id = UUID()
    let text: String
}

/// The bottom of a chat: the microphone in the middle, the system keyboard
/// (scribble, dictation, typing) beside it.
struct TalkBar: View {
    let onText: (String) -> Void

    var body: some View {
        HStack(alignment: .bottom) {
            TextFieldLink(prompt: Text("Message")) {
                Image(systemName: "keyboard")
                    .font(.body)
                    .frame(width: 34, height: 34)
                    .background(.thinMaterial, in: Circle())
            } onSubmit: { text in
                onText(text)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Type a message")
            Spacer(minLength: 0)
            TalkButton(onText: onText)
            Spacer(minLength: 0)
            // Balances the keyboard button so the microphone stays centred.
            Color.clear.frame(width: 34, height: 34)
        }
        .padding(.horizontal, 10)
        .padding(.top, 6)
        .background(
            LinearGradient(colors: [.black.opacity(0), .black.opacity(0.85), .black], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()
        )
    }
}

/// The last look before sending: the text can be corrected with a tap.
struct DraftSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State var text: String
    let action: String
    let send: (String) -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 10) {
                    TextField("Message", text: $text, axis: .vertical)
                        .lineLimit(1...12)
                    sendButton
                }
                .padding(.horizontal, 4)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark") { dismiss() }
                }
            }
        }
    }

    @ViewBuilder private var sendButton: some View {
        let button = Button {
            let ready = text.trimmingCharacters(in: .whitespacesAndNewlines)
            dismiss()
            if !ready.isEmpty { send(ready) }
        } label: {
            Label(action, systemImage: "arrow.up")
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .tint(.accentColor)
        .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        // Double Tap sends without touching the screen.
        if #available(watchOS 11.0, *) {
            button.handGestureShortcut(.primaryAction)
        } else {
            button
        }
    }
}

private struct MessageView: View {
    let message: ChatMessage

    var body: some View {
        switch message.role {
        case .user:
            Text(message.text)
                .font(.body)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(Color.accentColor.opacity(0.85), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 18)
        case .assistant:
            VStack(alignment: .leading, spacing: 4) {
                Text(Self.rendered(message.text))
                    .font(.body)
                if message.truncated == true {
                    Label("Continues on iPhone", systemImage: "iphone")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// Inline Markdown (bold, code, links) reads as text; anything that does
    /// not parse is shown as written.
    private static func rendered(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }
}

private struct OutgoingView: View {
    let message: OutgoingMessage
    @ObservedObject var model: ChatModel

    var body: some View {
        VStack(alignment: .trailing, spacing: 3) {
            Text(message.text)
                .font(.body)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(Color.accentColor.opacity(message.failed ? 0.3 : 0.5), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
            if message.failed {
                HStack(spacing: 8) {
                    Button("Retry") {
                        Task { await model.retry(message) }
                    }
                    Button("Delete", role: .destructive) {
                        model.discard(message)
                    }
                }
                .font(.caption2)
                .buttonStyle(.bordered)
            } else {
                Text("Sending…")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 18)
    }
}

/// An agent asks before it acts. What the server lets a watch answer gets two
/// buttons; everything else points to the phone.
private struct RequestCard: View {
    let request: ChatRequest
    @ObservedObject var model: ChatModel

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(request.title, systemImage: "hand.raised.fill")
                .font(.headline)
                .foregroundStyle(.orange)
            if let detail = request.detail, !detail.isEmpty {
                Text(detail)
                    .font(.footnote.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(6)
            }
            if request.answerable == true {
                HStack(spacing: 6) {
                    Button("Deny", role: .destructive) {
                        Task { await model.answer(approve: false) }
                    }
                    Button("Allow") {
                        Task { await model.answer(approve: true) }
                    }
                    .tint(.green)
                }
                .buttonStyle(.bordered)
                .disabled(model.answering)
            } else {
                Label("Answer on your iPhone", systemImage: "iphone")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.16), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
    }
}

private struct WorkingLine: View {
    var body: some View {
        Label {
            Text("Working…")
        } icon: {
            Image(systemName: "circle.dotted")
                .symbolEffect(.variableColor.iterative, options: .repeating)
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}
