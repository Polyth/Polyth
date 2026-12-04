import SwiftUI

/// Starts a chat by voice: pick the project (the last one is remembered),
/// hold the microphone, look the text over, go.
struct NewChatView: View {
    @EnvironmentObject private var store: WatchStore
    @AppStorage("new-chat.project") private var remembered = ""
    @State private var draft: Draft?
    @State private var starting = false
    @State private var problem: WatchProblem?
    /// One key per chat being started: a retry after a lost answer must not
    /// start a second chat.
    @State private var key = UUID().uuidString

    private var project: ProjectSummary? {
        store.projects.first { $0.id == remembered } ?? store.projects.first
    }

    private var selection: Binding<String> {
        Binding(get: { project?.id ?? "" }, set: { remembered = $0 })
    }

    var body: some View {
        VStack(spacing: 8) {
            if store.projects.count > 1 {
                Picker("Project", selection: selection) {
                    ForEach(store.projects) { project in
                        Text(project.name).tag(project.id)
                    }
                }
                .pickerStyle(.navigationLink)
            } else if let project {
                Text(project.name)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if starting {
                ProgressView("Starting…")
            } else if project == nil {
                missingProject
            } else {
                if let problem {
                    Text(problem.title)
                        .font(.caption2)
                        .foregroundStyle(.orange)
                }
                TalkBar { text in draft = Draft(text: text) }
            }
        }
        .navigationTitle("New chat")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if store.overview == nil { await store.refresh() }
        }
        .sheet(item: $draft) { draft in
            DraftSheet(text: draft.text, action: "Start") { text in
                Task { await start(text) }
            }
        }
    }

    @ViewBuilder private var missingProject: some View {
        if let problem = store.problem {
            ProblemView(problem: problem) { await store.refresh() }
        } else if store.overview == nil {
            ProgressView()
        } else {
            Text("Add a project in Polyth on your iPhone first.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
    }

    private func start(_ text: String) async {
        guard let project, !starting else { return }
        starting = true
        defer { starting = false }
        do {
            let id = try await store.create(in: project.id, text: text, key: key)
            remembered = project.id
            key = UUID().uuidString
            // The new chat takes this screen's place: Back leads to the list.
            store.path = [.chat(id)]
        } catch {
            problem = WatchProblem(error)
            // Keep the words: one tap sends them again under the same key.
            draft = Draft(text: text)
        }
    }
}
