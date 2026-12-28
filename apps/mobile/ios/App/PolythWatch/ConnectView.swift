import SwiftUI

/// What is wrong with the connection and every way out of it.
struct ConnectHelp: View {
    @Environment(AppModel.self) private var app
    let trouble: Trouble

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: trouble.symbol)
                .font(.system(size: 28, weight: .medium))
                .foregroundStyle(Theme.amber)
                .padding(.top, 4)
            Text(trouble.title).font(.system(.headline, design: .rounded))
            Text(trouble.advice).font(.footnote).foregroundStyle(.secondary)
            Button(tr("Try again")) { app.retry() }
                .buttonStyle(.pill(.filled(Theme.accent)))
                .doubleTap()
                .padding(.top, 4)
            NavigationLink(value: Route.connect) { Text(tr("Connect with a code")) }
                .buttonStyle(.pill())
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 4)
    }
}

/// Connects the watch by itself: the server's address and a one-time code from
/// its Link page. No iPhone takes part.
struct ConnectView: View {
    @Environment(AppModel.self) private var app
    @AppStorage("connect.address") private var address = ""
    @State private var typing = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 9) {
                Text(tr("Connect with a code")).font(.system(.headline, design: .rounded))
                step(1, tr("In Polyth on a computer or phone, open Settings, then Polyth Link. Under Apple Watch, press “Connect with a code”."))
                step(2, tr("Enter the server's address:"))
                TextField("polyth.example.com", text: $address)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textContentType(.URL)
                step(3, tr("Enter the code from that page:"))
                Button(tr("Enter the code")) { typing = true }
                    .buttonStyle(.pill(.filled(Theme.accent)))
                    .disabled(WatchRoute.origin(address) == nil)
                if !address.isEmpty, WatchRoute.origin(address) == nil {
                    Text(WatchLink.CodeTrouble.address.words).font(.caption2).foregroundStyle(Theme.amber)
                }
            }
            .padding(.horizontal, 6)
        }
        .backdrop(Theme.accent)
        #if DEBUG
        .onAppear { if WatchDemo.screen == "code" { typing = true } }
        #endif
        .fullScreenCover(isPresented: $typing) {
            CodePad(address: address) {
                typing = false
                app.navigator.home()
            } close: {
                typing = false
            }
        }
    }

    private func step(_ number: Int, _ words: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Text(String(number))
                .font(.system(size: 12, weight: .bold, design: .rounded))
                .frame(width: 19, height: 19)
                .background(Circle().fill(Theme.accent))
            Text(words).font(.footnote)
        }
    }
}

/// Eight digits on keys large enough for a finger.
struct CodePad: View {
    @Environment(AppModel.self) private var app
    let address: String
    let done: () -> Void
    let close: () -> Void

    @State private var code = ""
    @State private var busy = false
    @State private var trouble: WatchLink.CodeTrouble?

    private static let length = 8

    var body: some View {
        NavigationStack {
            VStack(spacing: 4) {
                digits
                if let trouble {
                    ScrollView {
                        VStack(spacing: 8) {
                            Text(trouble.words).font(.footnote).multilineTextAlignment(.center).foregroundStyle(Theme.amber)
                            Button(tr("Try again")) {
                                code = trouble == .wrongCode ? "" : code
                                self.trouble = nil
                                if code.count == Self.length { connect() }
                            }
                            .buttonStyle(.pill(.filled(Theme.accent)))
                        }
                        .padding(.horizontal, 6)
                    }
                } else if busy {
                    Loading(words: tr("Connecting…")).frame(maxHeight: .infinity)
                } else {
                    keys
                }
            }
            .backdrop(Theme.accent)
            #if DEBUG
            .onAppear { if WatchDemo.screen == "code" { code = "48213" } }
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(action: close) { Image(systemName: "xmark").foregroundStyle(.white) }
                        .tint(Theme.quiet)
                        .accessibilityLabel(tr("Close"))
                }
            }
        }
    }

    private var digits: some View {
        HStack(spacing: 4) {
            ForEach(0..<Self.length, id: \.self) { index in
                let digit = index < code.count ? String(Array(code)[index]) : ""
                Text(digit)
                    .font(.system(size: 17, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .frame(maxWidth: .infinity, minHeight: 24)
                    .background(alignment: .bottom) {
                        Capsule().fill(index == code.count ? Theme.cyan : .white.opacity(0.3)).frame(height: 2)
                    }
                if index == 3 { Spacer().frame(width: 5) }
            }
        }
        .padding(.horizontal, 8)
        // A code is read from the left in every language.
        .environment(\.layoutDirection, .leftToRight)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(tr("Code"))
        .accessibilityValue(code)
    }

    private var keys: some View {
        VStack(spacing: 3) {
            ForEach([["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], ["", "0", "⌫"]], id: \.self) { row in
                HStack(spacing: 3) {
                    ForEach(row, id: \.self) { key in
                        if key.isEmpty {
                            Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            Button { press(key) } label: {
                                Group {
                                    if key == "⌫" { Image(systemName: "delete.left") } else { Text(key) }
                                }
                                .font(.system(size: 19, weight: .medium, design: .rounded))
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(.white.opacity(key == "⌫" ? 0.06 : 0.14)))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.touch)
                            .accessibilityLabel(key == "⌫" ? tr("Delete") : key)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 5)
        .environment(\.layoutDirection, .leftToRight)
    }

    private func press(_ key: String) {
        Haptic.click.play()
        if key == "⌫" {
            code = String(code.dropLast())
        } else if code.count < Self.length {
            code += key
            if code.count == Self.length { connect() }
        }
    }

    private func connect() {
        guard !busy else { return }
        busy = true
        Task {
            do {
                try await app.link.connect(address: address, code: code)
                Haptic.done.play()
                done()
            } catch {
                trouble = error as? WatchLink.CodeTrouble ?? .silent
                Haptic.failed.play()
            }
            busy = false
        }
    }
}
