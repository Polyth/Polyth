import SwiftUI

/// One long message or report to the end, page by page as one reads on.
struct WholeView: View {
    @Environment(AppModel.self) private var app
    let load: (_ from: Int) async throws -> WholeText

    @State private var blocks: [Block] = []
    @State private var next: Int? = 0
    @State private var cut = false
    @State private var trouble: Trouble?

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                BlocksView(blocks: blocks).equatable()
                if let trouble {
                    TroublePage(trouble: trouble) { self.trouble = nil }
                } else if next != nil {
                    Loading().task(id: next) { await read() }
                } else if cut {
                    Text(tr("The rest is on your iPhone or computer.")).font(.footnote).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 4)
        }
        .pageStyle(Theme.accent)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { app.speaker.toggle("whole", blocks.spoken) } label: {
                    Image(systemName: app.speaker.reading == "whole" ? "stop.fill" : "speaker.wave.2.fill").foregroundStyle(.white)
                }
                .tint(Theme.quiet)
                .disabled(blocks.isEmpty)
                .accessibilityLabel(app.speaker.reading == "whole" ? tr("Stop reading") : tr("Read aloud"))
            }
        }
        .onDisappear { app.speaker.stop() }
    }

    private func read() async {
        guard let from = next else { return }
        do {
            let page = try await load(from)
            blocks += page.blocks
            // A page that does not move on would be asked for for ever.
            next = page.next.flatMap { $0 > from ? $0 : nil }
            cut = page.cut
        } catch {
            if !Task.isCancelled { trouble = Trouble(error) }
        }
    }
}
