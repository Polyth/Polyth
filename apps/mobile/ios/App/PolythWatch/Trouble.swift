import Foundation

/// Why there is no answer. Each case has one sentence the person can act on
/// (`TroubleWords.swift`).
enum Trouble: String, Error, Equatable, Codable {
    // The way to the server.
    /// The watch has no route of its own yet and the iPhone does not answer.
    case phoneAway
    /// The iPhone was restarted and not unlocked since.
    case phoneLocked
    /// Polyth is not installed on the iPhone.
    case phoneWithoutApp
    /// Polyth on the iPhone is not connected to a server.
    case phoneUnpaired
    /// The iPhone answered, but could not reach the server either.
    case phoneOffline
    /// The watch has a route, but the server does not answer.
    case offline
    /// The server no longer accepts the watch's access.
    case expired

    // What the server said.
    case outdated
    case forbidden
    case missing
    case conflict
    case invalid
    case unavailable
    case noDictation
    /// Not an answer of this version of Polyth.
    case unreadable

    /// Nothing is wrong with the request itself: trying again later may help.
    var passes: Bool {
        switch self {
        case .phoneAway, .phoneLocked, .phoneWithoutApp, .phoneUnpaired, .phoneOffline, .offline, .expired, .unavailable: return true
        case .outdated, .forbidden, .missing, .conflict, .invalid, .noDictation, .unreadable: return false
        }
    }

    init(_ error: Error) {
        self = error as? Trouble ?? .unreadable
    }

    /// What a status other than 2xx means.
    init(status: Int, refusal: String?) {
        switch status {
        case 400, 413, 415: self = .invalid
        case 401: self = .expired
        case 403: self = .forbidden
        case 404: self = .missing
        case 409: self = .conflict
        case 503 where refusal == "dictation-unavailable": self = .noDictation
        // Polyth's own refusal names itself; anything else is a proxy in
        // front of a server that does not run.
        case 503 where refusal != nil: self = .unavailable
        case 502, 503, 504, 520...530: self = .offline
        default: self = .unavailable
        }
    }

    /// An error code of the iPhone's link (`PolythLinkRequestError`).
    init(relay code: String) {
        switch code {
        case "needs-pairing": self = .phoneUnpaired
        case "device-revoked": self = .expired
        case "request-denied": self = .invalid
        case "response-too-large": self = .unreadable
        case "audio-invalid": self = .invalid
        default: self = .phoneOffline
        }
    }
}
