#if canImport(WatchKit)
import WatchKit
#endif

/// The few taps on the wrist the app gives.
enum Haptic {
    /// Something new waits for the person.
    case notice
    case done
    case failed
    case start
    case stop
    case click

    @MainActor
    func play() {
        #if canImport(WatchKit)
        let type: WKHapticType
        switch self {
        case .notice: type = .notification
        case .done: type = .success
        case .failed: type = .failure
        case .start: type = .start
        case .stop: type = .stop
        case .click: type = .click
        }
        WKInterfaceDevice.current().play(type)
        #endif
    }
}
