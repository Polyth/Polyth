import SwiftUI

/// A new chat: pick the project once, then say what it is about.
struct NewChatView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 7) {
                SectionTitle(text: tr("In which project?"))
                ForEach(app.home.projects) { project in
                    let picked = project.id == app.project?.id
                    Button {
                        app.preferences.project = project.id
                        Haptic.click.play()
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: picked ? "folder.fill" : "folder").foregroundStyle(picked ? Theme.sky : .secondary)
                            Text(project.name)
                                .font(.system(.callout, design: .rounded, weight: picked ? .semibold : .regular))
                                .lineLimit(2)
                            Spacer(minLength: 0)
                            if picked { Image(systemName: "checkmark").font(.footnote.weight(.bold)).foregroundStyle(Theme.sky) }
                        }
                        .card(picked ? Theme.accent : nil)
                    }
                    .buttonStyle(.touch)
                    .accessibilityAddTraits(picked ? .isSelected : [])
                }
                if app.home.projects.isEmpty {
                    EmptyNote(symbol: "folder", title: tr("No projects yet"), detail: tr("Add one in Polyth on your iPhone or computer."))
                }
            }
            .padding(.horizontal, 4)
        }
        .backdrop(Theme.accent)
        .navigationTitle(tr("New chat"))
        .safeAreaInset(edge: .bottom) {
            if let project = app.project {
                TalkBar(to: .project(id: project.id, name: project.name)) {
                    // Keeps the microphone in the middle.
                    Color.clear.frame(width: 40, height: 40)
                }
            }
        }
    }
}
