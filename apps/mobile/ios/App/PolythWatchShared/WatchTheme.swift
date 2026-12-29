import SwiftUI

/// The colours of the app and of its watch-face widgets: the icon's gradient,
/// and amber only for what waits for the person.
enum Theme {
    static let cyan = Color(red: 0.10, green: 0.89, blue: 1.00)
    static let accent = Color(red: 0.17, green: 0.36, blue: 1.00)
    static let violet = Color(red: 0.56, green: 0.19, blue: 0.94)
    static let pink = Color(red: 0.88, green: 0.33, blue: 0.97)

    /// The accent, light enough to be read as text on black.
    static let sky = Color(red: 0.48, green: 0.68, blue: 1.00)
    static let amber = Color(red: 1.00, green: 0.73, blue: 0.27)
    static let green = Color(red: 0.27, green: 0.83, blue: 0.49)
    static let red = Color(red: 1.00, green: 0.40, blue: 0.38)

    static let brand = LinearGradient(
        colors: [cyan, accent, violet, pink], startPoint: .topLeading, endPoint: .bottomTrailing
    )
}
