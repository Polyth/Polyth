import SwiftUI
import WidgetKit

/// Polyth on the watch face, drawn with what is true now, and how to put it
/// there.
struct FacesView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                GlanceFace(glance: glance, family: .accessoryRectangular)
                    .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
                    .card()
                face(tr("What waits for you, and your day with the coach.")) { GlanceFace(glance: glance, family: .accessoryCircular) }
                face(tr("Opens Polyth and listens.")) { TalkFace(family: .accessoryCircular) }
                StepLine(number: 1, words: tr("Touch and hold the watch face, then tap Edit."))
                    .padding(.top, 4)
                StepLine(number: 2, words: tr("Swipe left to the end, tap a place and turn the Digital Crown to Polyth."))
            }
            .padding(.horizontal, 4)
        }
        .pageStyle(Theme.accent)
        .navigationTitle(tr("On the watch face"))
    }

    private var glance: WatchGlance? {
        app.home.overview.map { WatchGlance($0, language: WatchLanguage.code) }
    }

    private func face(_ words: String, @ViewBuilder _ face: () -> some View) -> some View {
        HStack(spacing: 10) {
            face().frame(width: 50, height: 50).clipShape(Circle()).accessibilityHidden(true)
            Text(words).font(.footnote).foregroundStyle(.secondary)
        }
    }
}
