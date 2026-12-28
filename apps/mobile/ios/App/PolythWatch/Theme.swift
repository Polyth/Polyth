import SwiftUI

// Shapes of the app: the black of the display, a soft light in the page's own
// colour, rounded cards and round buttons.

extension Theme {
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
            .safeAreaInset(edge: .bottom, spacing: 0) { bar.inAppDirection().padding(.bottom, 10 - below) }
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

    /// Reads in the direction of the app's language. The bar at the top keeps
    /// the watch's own direction, because the clock is there.
    func inAppDirection() -> some View {
        environment(\.layoutDirection, WatchLanguage.readsRightToLeft ? .rightToLeft : .leftToRight)
    }

    /// What every page has: a soft light of its own colour at the top of the
    /// black display, and the app's reading direction.
    func pageStyle(_ tint: Color) -> some View {
        inAppDirection().containerBackground(for: .navigation) {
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
