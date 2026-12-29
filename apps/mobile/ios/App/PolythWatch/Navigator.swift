import Foundation
import Observation

enum Route: Hashable {
    case chat(String)
    /// A letter that has no chat yet: the page becomes its chat.
    case sent(String)
    /// One whole message or report.
    case message(chat: String, seq: Int)
    case report(agent: String, run: String)
    case chats
    case agent(String)
    case agents
    case coach
    case newChat
    case settings
    case connect
    /// Polyth's widgets and how to add them to the watch face.
    case faces
}

/// Whom the microphone talks to.
enum Listener: Hashable {
    case coach(name: String)
    case agent(id: String, name: String)
    case chat(id: String, title: String)
    /// A new chat in this project.
    case project(id: String, name: String)
}

/// The open voice screen.
struct Talk: Hashable, Identifiable {
    let to: Listener
    /// Words to begin with: a suggestion the person picked.
    var words = ""
    var id: Self { self }
}

/// Where the person is, and where a tap on a notification, the watch face or a
/// Siri phrase leads.
@MainActor
@Observable
final class Navigator {
    var path: [Route] = []
    var talk: Talk?
    /// Asked for before the overview was there (a tap on the watch face that
    /// opened the app): done once it is.
    var pending: Wish?

    enum Wish: String {
        case talk
        case needs
        case newChat
        case coach
    }

    func open(_ route: Route) {
        talk = nil
        path = [route]
    }

    func home() {
        talk = nil
        path = []
    }

    /// Goes to a page that is already open instead of opening it twice.
    func show(_ route: Route) {
        if let index = path.firstIndex(of: route) {
            path.removeSubrange((index + 1)...)
        } else {
            path.append(route)
        }
    }

    /// `polyth://session/<id>` in a text, `polyth-watch://<wish>` from the
    /// watch face. False for everything else.
    func open(_ url: URL) -> Bool {
        switch (url.scheme, url.host) {
        case ("polyth", "session"):
            let id = url.lastPathComponent
            guard !id.isEmpty, id != "/" else { return false }
            show(.chat(id))
            return true
        case ("polyth-watch", let wish?):
            pending = Wish(rawValue: wish)
            return pending != nil
        default:
            return false
        }
    }
}
