import Foundation

/// One line that says what is wrong, one that says what helps.
extension Trouble {
    var title: String {
        switch self {
        case .phoneAway: return tr("No connection yet")
        case .phoneLocked: return tr("Unlock your iPhone")
        case .phoneWithoutApp: return tr("Polyth is not on your iPhone")
        case .phoneUnpaired: return tr("Your iPhone has no server")
        case .phoneOffline: return tr("The iPhone can't reach the server")
        case .offline: return tr("The server does not answer")
        case .expired: return tr("This watch has to be connected again")
        case .outdated: return tr("The server needs an update")
        case .forbidden: return tr("Not allowed from this watch")
        case .missing: return tr("It is no longer there")
        case .conflict: return tr("Already answered or changed")
        case .invalid: return tr("The server did not accept it")
        case .unavailable: return tr("Not possible right now")
        case .noDictation: return tr("Speech recognition is off")
        case .unreadable: return tr("The answer could not be read")
        }
    }

    var advice: String {
        switch self {
        case .phoneAway:
            return tr("Open Polyth on your iPhone once while it is nearby. The watch then gets its own way to your server and no longer needs the phone.")
        case .phoneLocked: return tr("It was restarted and has to be unlocked once.")
        case .phoneWithoutApp: return tr("Install Polyth on the iPhone, or connect this watch by itself with a code.")
        case .phoneUnpaired: return tr("Connect Polyth on the iPhone to your server, or connect this watch by itself with a code.")
        case .phoneOffline: return tr("Check that your server is running and the iPhone is online.")
        case .offline: return tr("Check that the watch has Wi-Fi or cellular and your server is running.")
        case .expired: return tr("Open Polyth on your iPhone, or connect with a new code.")
        case .outdated: return tr("Update Polyth on your server to use the watch app.")
        case .forbidden: return tr("What this device may do is set on your server, under Polyth Link.")
        case .missing: return tr("It was deleted, or it belongs to another server.")
        case .conflict: return tr("Somebody answered it on another device.")
        case .invalid: return tr("Try it with other words, or on your iPhone.")
        case .unavailable: return tr("Try again in a moment.")
        case .noDictation: return tr("Turn it on in Polyth's voice settings, or type here.")
        case .unreadable: return tr("Update Polyth on your server and on the watch.")
        }
    }

    var symbol: String {
        switch self {
        case .phoneAway, .phoneLocked, .phoneWithoutApp, .phoneUnpaired: return "iphone.slash"
        case .phoneOffline, .offline: return "wifi.exclamationmark"
        case .expired: return "key.slash"
        case .outdated, .unreadable: return "arrow.triangle.2.circlepath"
        case .forbidden: return "hand.raised.fill"
        case .missing: return "questionmark.circle"
        case .conflict: return "checkmark.circle"
        case .invalid, .unavailable: return "exclamationmark.triangle.fill"
        case .noDictation: return "mic.slash.fill"
        }
    }
}

extension WatchLink.CodeTrouble {
    var words: String {
        switch self {
        case .address: return tr("This is not an address of a server.")
        case .silent: return tr("Nobody answers at this address. Check it, and the watch's connection.")
        case .stranger: return tr("Something answers there, but it is not a Polyth server that knows the watch app.")
        case .wrongCode: return tr("The code is wrong or no longer works. Make a new one under Polyth Link.")
        }
    }
}

extension WatchLanguage {
    static func title(of code: String?) -> String {
        code.map(name) ?? tr("As on the iPhone")
    }
}
