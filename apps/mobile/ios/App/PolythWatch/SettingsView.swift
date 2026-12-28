import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var app
    @State private var forgetting = false

    var body: some View {
        @Bindable var preferences = app.preferences
        List {
            Section(tr("Connection")) {
                VStack(alignment: .leading, spacing: 3) {
                    Label(state.words, systemImage: state.symbol)
                        .font(.system(.callout, design: .rounded, weight: .semibold))
                        .foregroundStyle(state.color)
                    Text(detail).font(.footnote).foregroundStyle(.secondary)
                    if let at = app.link.answeredAt {
                        TimelineView(.everyMinute) { _ in
                            Text(tr("Last answer: %@", Moments.at(at.timeIntervalSince1970 * 1000)))
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                    }
                }
                .padding(.vertical, 4)
                if app.link.codeRoute != nil {
                    Button(tr("Use the iPhone's connection"), role: .destructive) { forgetting = true }
                } else {
                    NavigationLink(tr("Connect with a code"), value: Route.connect)
                }
            }
            Section {
                Toggle(tr("Send right away"), isOn: $preferences.sendsAtOnce)
                Toggle(tr("Stop after a pause"), isOn: $preferences.endsAfterPause)
                Toggle(tr("Read answers aloud"), isOn: $preferences.readsAnswers)
            } header: {
                Text(tr("Voice"))
            } footer: {
                Text(tr("Answers are read aloud when you asked by voice."))
            }
            Section {
                NavigationLink(tr("On the watch face"), value: Route.faces)
            }
            Section(tr("Language")) {
                NavigationLink { LanguagePage() } label: {
                    Text(WatchLanguage.title(of: WatchLanguage.own))
                }
            }
            Section {
                EmptyView()
            } footer: {
                Text("Polyth \(version)")
            }
        }
        .pageStyle(Theme.accent)
        .navigationTitle(tr("Settings"))
        .confirmationDialog(tr("Disconnect this watch from the server?"), isPresented: $forgetting, titleVisibility: .visible) {
            Button(tr("Disconnect"), role: .destructive) { Task { await app.link.forgetCode() } }
            Button(tr("Cancel"), role: .cancel) {}
        } message: {
            Text(tr("Its access ends. The watch then uses the connection of your iPhone."))
        }
    }

    private var state: (words: String, symbol: String, color: Color) {
        if let trouble = app.link.trouble { return (trouble.title, trouble.symbol, Theme.amber) }
        switch app.link.way {
        case .direct: return (tr("Connected directly"), "checkmark.circle.fill", Theme.green)
        case .phone: return (tr("Connected through the iPhone"), "iphone", Theme.sky)
        case .none: return (tr("Connecting…"), "ellipsis.circle", .secondary)
        }
    }

    private var detail: String {
        if app.link.trouble != nil, app.link.route == nil { return app.link.trouble?.advice ?? "" }
        if let route = app.link.route {
            return app.link.way == .phone
                ? tr("The watch can't reach %@ by itself right now.", route.host)
                : tr("%@. The iPhone is not needed.", route.host)
        }
        return app.link.way == .phone ? tr("Your server has no public address, so the watch works only near the iPhone.") : ""
    }

    private var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "") (\(info?["CFBundleVersion"] as? String ?? ""))"
    }
}

private struct LanguagePage: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        List {
            row(nil)
            ForEach(WatchLanguage.all, id: \.self) { row($0) }
        }
        .pageStyle(Theme.accent)
        .navigationTitle(tr("Language"))
    }

    private func row(_ code: String?) -> some View {
        Button { app.choose(language: code) } label: {
            HStack {
                Text(WatchLanguage.title(of: code))
                Spacer(minLength: 0)
                if WatchLanguage.own == code { Image(systemName: "checkmark").foregroundStyle(Theme.sky) }
            }
        }
        .accessibilityAddTraits(WatchLanguage.own == code ? .isSelected : [])
    }
}
