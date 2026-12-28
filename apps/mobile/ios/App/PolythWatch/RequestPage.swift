import SwiftUI

/// A risky request in full: everything it would do and why it is risky, then a
/// second deliberate step before it is allowed.
struct RequestPage: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let request: Request
    let chat: String
    @State private var sure = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 9) {
                    Text(request.title).font(.system(.headline, design: .rounded))
                    if let detail = request.detail {
                        Text(detail)
                            .font(.system(size: 12, design: .monospaced))
                            .card(inset: 9)
                    }
                    ForEach(request.warnings, id: \.self) { warning in
                        Label(warning, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(Theme.amber)
                    }
                    Button(tr("Allow once…")) { sure = true }
                        .buttonStyle(.pill(.filled(Theme.amber)))
                        .padding(.top, 4)
                    Button(tr("Deny")) {
                        app.desk.deny(request, in: chat)
                        dismiss()
                    }
                    .buttonStyle(.pill(.danger))
                }
                .padding(.horizontal, 4)
            }
            .pageStyle(Theme.amber)
            .toolbar { CloseItem { dismiss() } }
            .confirmationDialog(tr("Allow this risky action?"), isPresented: $sure, titleVisibility: .visible) {
                Button(tr("Allow once"), role: .destructive) {
                    app.desk.allow(request, in: chat)
                    dismiss()
                }
                Button(tr("Cancel"), role: .cancel) {}
            }
        }
    }
}
