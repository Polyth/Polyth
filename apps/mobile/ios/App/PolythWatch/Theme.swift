import SwiftUI

/// Colours and shapes of the app: the black of the display, a soft light from
/// the icon's gradient, and amber only for what waits for the person.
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

    /// Behind the small buttons of the top bar.
    static let quiet = Color.white.opacity(0.2)

    static let radius: CGFloat = 18
}

/// A page's bar at the very bottom of the display. The safe area alone would
/// leave it hanging in the middle of the page; between the round corners there
/// is room for round buttons.
private struct BottomBar<Bar: View>: ViewModifier {
    let bar: Bar
    @State private var below: CGFloat = 0

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .bottom, spacing: 0) { bar.padding(.bottom, 10 - below) }
            .background {
                GeometryReader { place in
                    Color.clear.onChange(of: place.safeAreaInsets.bottom, initial: true) { _, now in below = now }
                }
            }
    }
}

/// A rounded surface; tinted when it wants attention.
private struct CardSurface: ViewModifier {
    var tint: Color?
    var inset: CGFloat

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, inset)
            .padding(.vertical, inset - 1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: Theme.radius, style: .continuous)
                    .fill((tint ?? .white).opacity(tint == nil ? 0.10 : 0.17))
                if let tint {
                    RoundedRectangle(cornerRadius: Theme.radius, style: .continuous)
                        .strokeBorder(tint.opacity(0.28), lineWidth: 1)
                }
            }
    }
}

/// The translucent round surface of a small control.
private struct Glass: ViewModifier {
    func body(content: Content) -> some View {
        if #available(watchOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: Circle())
        } else {
            content.background(.ultraThinMaterial, in: Circle())
        }
    }
}

extension View {
    func card(_ tint: Color? = nil, inset: CGFloat = 11) -> some View {
        modifier(CardSurface(tint: tint, inset: inset))
    }

    func glass() -> some View { modifier(Glass()) }

    func bottomBar(@ViewBuilder _ bar: () -> some View) -> some View { modifier(BottomBar(bar: bar())) }

    /// Two buttons side by side: a long word gets smaller instead of breaking.
    func oneLine() -> some View { lineLimit(1).minimumScaleFactor(0.7) }

    /// A soft light of the page's own colour at the top of the black display.
    func backdrop(_ tint: Color) -> some View {
        containerBackground(for: .navigation) {
            ZStack {
                Color.black
                RadialGradient(
                    colors: [tint.opacity(0.40), tint.opacity(0.10), .clear],
                    center: UnitPoint(x: 0.5, y: -0.05), startRadius: 4, endRadius: 200
                )
            }
        }
        #if DEBUG
        .defaultScrollAnchor(WatchDemo.showsEnd ? .bottom : nil)
        #endif
    }

    /// Two fingers pinched together do the page's main thing, where the watch
    /// knows the gesture.
    @ViewBuilder
    func doubleTap(_ on: Bool = true) -> some View {
        if #available(watchOS 11.0, *) {
            handGestureShortcut(.primaryAction, isEnabled: on)
        } else {
            self
        }
    }
}

// MARK: Buttons

/// A button that looks like what it holds and answers to the finger.
struct TouchStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.7 : 1)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// The buttons of a card: one filled, the others quiet.
struct PillStyle: ButtonStyle {
    enum Weight {
        case filled(Color)
        case quiet
        case danger
    }

    var weight: Weight = .quiet
    /// One line in the middle, or an answer of several lines.
    var leading = false

    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(.footnote, design: .rounded, weight: .semibold))
            .multilineTextAlignment(leading ? .leading : .center)
            .foregroundStyle(ink)
            .padding(.horizontal, 9)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 38, alignment: leading ? .leading : .center)
            .background(RoundedRectangle(cornerRadius: 15, style: .continuous).fill(fill))
            .contentShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
            .opacity(enabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }

    private var ink: Color {
        switch weight {
        case .filled(let color): return color == Theme.amber || color == Theme.green ? .black : .white
        case .quiet: return .white
        case .danger: return Theme.red
        }
    }

    private var fill: Color {
        switch weight {
        case .filled(let color): return color
        case .quiet: return .white.opacity(0.15)
        case .danger: return Theme.red.opacity(0.18)
        }
    }
}

extension ButtonStyle where Self == PillStyle {
    static func pill(_ weight: PillStyle.Weight = .quiet, leading: Bool = false) -> PillStyle {
        PillStyle(weight: weight, leading: leading)
    }
}

extension ButtonStyle where Self == TouchStyle {
    static var touch: TouchStyle { TouchStyle() }
}
