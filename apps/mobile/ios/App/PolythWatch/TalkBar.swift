import SwiftUI

/// The bottom of every main page: type, speak, and what else the page does.
struct TalkBar<More: View>: View {
    @Environment(AppModel.self) private var app
    /// Nil: nothing can be said here.
    let to: Listener?
    let more: More

    init(to listener: Listener?, @ViewBuilder more: () -> More) {
        to = listener
        self.more = more()
    }

    var body: some View {
        HStack(alignment: .center) {
            if let to {
                TextFieldLink(prompt: Text(to.prompt)) {
                    BarIcon(symbol: "keyboard")
                } onSubmit: { words in
                    app.tell(to, words)
                }
                .buttonStyle(.touch)
                .accessibilityLabel(tr("Type"))
                Spacer(minLength: 4)
                microphone(to)
                Spacer(minLength: 4)
            } else {
                Spacer()
            }
            more.buttonStyle(.touch)
        }
        .padding(.horizontal, 10)
        .padding(.top, 4)
        .background(alignment: .bottom) {
            // Text that scrolls under the buttons fades out.
            LinearGradient(colors: [.clear, .black.opacity(0.75), .black], startPoint: .top, endPoint: .bottom)
                .padding(.top, -14)
                .ignoresSafeArea(edges: [.bottom, .horizontal])
                .allowsHitTesting(false)
        }
    }

    @ViewBuilder
    private func microphone(_ listener: Listener) -> some View {
        if app.home.can.dictate {
            Button { app.talk(to: listener) } label: { Orb() }
                .buttonStyle(.touch)
                .doubleTap()
                .accessibilityLabel(tr("Speak"))
                .accessibilityHint(listener.prompt)
        } else {
            // The server writes no speech down: the watch does it itself.
            TextFieldLink(prompt: Text(listener.prompt)) {
                Orb()
            } onSubmit: { words in
                app.tell(listener, words)
            }
            .buttonStyle(.touch)
            .accessibilityLabel(tr("Speak"))
        }
    }
}

struct BarIcon: View {
    let symbol: String

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 40, height: 40)
            .contentShape(Circle())
            .glass()
    }
}

extension Listener {
    var name: String {
        switch self {
        case .coach(let name): return name.isEmpty ? tr("Coach") : name
        case .agent(_, let name): return name
        case .chat(_, let title): return title
        case .project(_, let name): return tr("New chat in %@", name)
        }
    }

    var prompt: String {
        switch self {
        case .coach, .agent: return tr("Message to %@", name)
        case .chat: return tr("Message")
        case .project: return name
        }
    }
}
