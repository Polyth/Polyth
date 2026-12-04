import SwiftUI

/// The first screen: start a chat by voice, then the chats that wait for the
/// person, the ones an agent is working on, and the recent rest.
struct ChatsView: View {
    @EnvironmentObject private var store: WatchStore

    var body: some View {
        List {
            Section {
                NavigationLink(value: Route.newChat) {
                    Label("New chat", systemImage: "mic.fill")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                }
                .listRowBackground(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(Color.accentColor.gradient)
                )
            }

            if store.overview == nil {
                Section {
                    if let problem = store.problem {
                        ProblemView(problem: problem) { await store.refresh() }
                    } else {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                    }
                }
                .listRowBackground(Color.clear)
            } else if store.chats.isEmpty {
                Section {
                    Text("No chats yet. Hold the microphone and say what you need.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .listRowBackground(Color.clear)
            }

            group("Needs you", store.waiting)
            group("Working", store.working)
            group("Recent", store.recent)
        }
        .navigationTitle(store.overview?.server ?? "Polyth")
        .refreshable { await store.refresh() }
        .task { await store.keepFresh() }
    }

    @ViewBuilder
    private func group(_ title: String, _ chats: [ChatSummary]) -> some View {
        if !chats.isEmpty {
            Section(title) {
                ForEach(chats) { chat in
                    NavigationLink(value: Route.chat(chat.id)) {
                        ChatRow(chat: chat)
                    }
                }
            }
        }
    }
}

private struct ChatRow: View {
    let chat: ChatSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                StateMark(state: chat.state)
                Text(chat.title)
                    .font(.headline)
                    .lineLimit(2)
            }
            if let preview = chat.preview, !preview.isEmpty {
                Text(preview)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            Text(footer)
                .font(.caption2)
                .foregroundStyle(.tertiary)
                .lineLimit(1)
        }
        .padding(.vertical, 2)
    }

    private var footer: String {
        var parts: [String] = []
        if let project = chat.projectName, !project.isEmpty { parts.append(project) }
        if let updated = chat.updated {
            parts.append(updated.formatted(.relative(presentation: .named)))
        }
        return parts.joined(separator: " · ")
    }
}

/// The one glyph that says what a chat is doing. A resting chat has none.
struct StateMark: View {
    let state: ChatState

    var body: some View {
        switch state {
        case .working:
            Image(systemName: "circle.dotted")
                .symbolEffect(.variableColor.iterative, options: .repeating)
                .foregroundStyle(Color.accentColor)
                .font(.footnote)
                .accessibilityLabel("Working")
        case .attention:
            Image(systemName: "hand.raised.fill")
                .foregroundStyle(.orange)
                .font(.footnote)
                .accessibilityLabel("Needs you")
        case .error:
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(.red)
                .font(.footnote)
                .accessibilityLabel("Stopped with an error")
        case .idle:
            EmptyView()
        }
    }
}

/// What went wrong, in one sentence, with a way to try again.
struct ProblemView: View {
    let problem: WatchProblem
    let retry: () async -> Void

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: problem.symbol)
                .font(.title2)
                .foregroundStyle(.secondary)
            Text(problem.title)
                .font(.headline)
            Text(problem.hint)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Try again") {
                Task { await retry() }
            }
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
    }
}
