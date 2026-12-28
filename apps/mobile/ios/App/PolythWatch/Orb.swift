import SwiftUI

/// The round light one talks to. Small, it is the microphone of every page;
/// large, it moves with the voice.
struct Orb: View {
    enum Mood {
        /// A still button.
        case still
        case listening
        /// The server writes the words down.
        case thinking
    }

    var size: CGFloat = 54
    var symbol = "mic.fill"
    var mood: Mood = .still
    /// How loud it is, 0...1.
    var level: Double = 0

    @Environment(\.accessibilityReduceMotion) private var calm
    @Environment(\.isLuminanceReduced) private var dimmed

    var body: some View {
        Group {
            if mood == .still || calm || dimmed {
                light(turn: 0)
            } else {
                TimelineView(.animation(minimumInterval: 1 / 30)) { timeline in
                    // Kept small: an angle is 32 bits wide on some watches.
                    light(turn: (timeline.date.timeIntervalSinceReferenceDate * speed).truncatingRemainder(dividingBy: 360))
                }
            }
        }
        .frame(width: size, height: size)
    }

    private var speed: Double { mood == .thinking ? 160 : 46 }
    private var loud: Double { mood == .listening ? level : 0 }

    private func light(turn: Double) -> some View {
        ZStack {
            if mood != .still {
                Circle()
                    .fill(colours)
                    .rotationEffect(.degrees(turn))
                    .scaleEffect(1.02 + loud * 0.42)
                    .blur(radius: size * 0.16)
                    .opacity(0.7)
            }
            Circle()
                .fill(colours)
                .rotationEffect(.degrees(mood == .still ? 200 : -turn))
                .scaleEffect(mood == .still ? 1 : 0.86 + loud * 0.12)
            Circle()
                .fill(RadialGradient(colors: [.white.opacity(0.42), .clear], center: UnitPoint(x: 0.34, y: 0.22), startRadius: 1, endRadius: size * 0.52))
                .scaleEffect(mood == .still ? 1 : 0.86 + loud * 0.12)
            Image(systemName: symbol)
                .font(.system(size: size * 0.40, weight: .semibold))
                .foregroundStyle(.white)
                .shadow(color: .black.opacity(0.28), radius: 2, y: 1)
                .symbolEffect(.variableColor.iterative, options: .repeating, isActive: mood == .thinking && !calm)
        }
        .animation(.easeOut(duration: 0.12), value: loud)
    }

    private var colours: AngularGradient {
        AngularGradient(colors: [Theme.cyan, Theme.accent, Theme.violet, Theme.pink, Theme.accent, Theme.cyan], center: .center)
    }
}
