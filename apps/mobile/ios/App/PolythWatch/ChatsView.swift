import SwiftUI

/// Every chat, newest first, with those that wait or work on top.
struct ChatsView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let home = app.home
        let waiting = home.chats.filter { $0.state == .attention }
        List {
            if waiting.isEmpty && home.workingChats.isEmpty && home.recentChats.isEmpty {
                EmptyNote(symbol: "bubble.left.and.bubble.right", title: tr("No chats yet"), detail: tr("Say something to start one."))
                    .listRowBackground(Color.clear)
            }
            section(tr("Waiting for you"), waiting)
            section(tr("Working"), home.workingChats)
            section(waiting.isEmpty && home.workingChats.isEmpty ? nil : tr("Recent"), home.recentChats)
        }
        .listSectionSpacing(.compact)
        .backdrop(Theme.accent)
        .navigationTitle(tr("Chats"))
        .safeAreaInset(edge: .bottom) {
            if home.can.create, !home.projects.isEmpty {
                HStack {
                    Spacer()
                    Button { app.navigator.show(.newChat) } label: { BarIcon(symbol: "square.and.pencil") }
                        .buttonStyle(.touch)
                        .accessibilityLabel(tr("New chat"))
                }
                .padding(.horizontal, 10)
            }
        }
    }

    @ViewBuilder
    private func section(_ title: String?, _ chats: [ChatRow]) -> some View {
        if !chats.isEmpty {
            Section {
                ForEach(chats) { chat in
                    NavigationLink(value: Route.chat(chat.id)) { ChatLine(chat: chat) }
                        .listRowBackground(
                            RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).fill(.white.opacity(0.10))
                        )
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if app.home.can.control {
                                Button { app.home.archive(chat) } label: {
                                    Label(tr("Archive"), systemImage: "archivebox.fill")
                                }
                                .tint(Theme.accent)
                            }
                        }
                }
            } header: {
                if let title { Text(title) }
            }
        }
    }
}

/// One chat in a list: its name, what was said last and what is going on.
struct ChatLine: View {
    let chat: ChatRow

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                if let mark {
                    Image(systemName: mark.symbol)
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(mark.color)
                        .accessibilityLabel(mark.words)
                }
                Text(chat.title)
                    .font(.system(.callout, design: .rounded, weight: .semibold))
                    .lineLimit(2)
                Spacer(minLength: 0)
            }
            if let preview = chat.preview {
                Text(chat.mine ? tr("You: %@", preview) : preview)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            HStack(spacing: 6) {
                if chat.state == .working {
                    WorkingDot()
                    Text(tr("Working")).foregroundStyle(Theme.cyan)
                    Elapsed(since: chat.since)
                } else {
                    Ago(at: chat.updatedAt)
                    if let project = chat.projectName { Text(project).lineLimit(1) }
                }
                Spacer(minLength: 0)
                CountBadge(count: chat.unread)
            }
            .font(.caption2)
            .foregroundStyle(.tertiary)
        }
        .padding(.vertical, 4)
    }

    private var mark: (symbol: String, color: Color, words: String)? {
        switch chat.state {
        case .attention: return ("hand.raised.fill", Theme.amber, tr("Waits for you"))
        case .error: return ("exclamationmark.triangle.fill", Theme.red, tr("Stopped after an error"))
        case .working: return nil
        case .idle:
            if chat.paused { return ("pause.fill", .secondary, tr("Paused")) }
            return chat.pinned ? ("pin.fill", Theme.sky, tr("Pinned")) : nil
        }
    }
}
