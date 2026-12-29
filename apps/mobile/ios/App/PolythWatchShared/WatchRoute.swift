import Foundation

/// Where the watch reaches the server by itself: the server's public HTTPS
/// origin and a token of the watch's own. The token reaches only `/api/watch/*`
/// and one notification read, and the server can take it back at any time.
struct WatchRoute: Codable, Equatable {
    enum Source: String, Codable {
        /// Handed over by the paired iPhone (`POST /api/tunnel/companion`); it
        /// speaks for that iPhone and ends with its pairing.
        case phone
        /// Connected with a one-time code (`POST /api/watch-claim`); no iPhone
        /// takes part.
        case code
    }

    /// Which of the iPhone's servers this is (an opaque key from the phone), or
    /// the host the person typed.
    let server: String
    let origin: URL
    let token: String
    let source: Source
    /// Unix milliseconds; the newest route of a phone wins.
    let issuedAt: Double

    init?(server: String, origin raw: String, token: String, source: Source, issuedAt: Double) {
        guard !server.isEmpty, let origin = Self.origin(raw), Self.isToken(token) else { return nil }
        self.server = server
        self.origin = origin
        self.token = token
        self.source = source
        self.issuedAt = issuedAt
    }

    /// `https://host[:port]` and nothing else, however it was typed: without a
    /// scheme, with a path, with a slash at the end.
    static func origin(_ raw: String) -> URL? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: " ", with: "").lowercased()
        guard !text.isEmpty else { return nil }
        if !text.contains("://") { text = "https://" + text }
        guard let parts = URLComponents(string: text), parts.scheme == "https",
              parts.user == nil, parts.password == nil,
              let host = parts.host, host.contains("."), !host.hasPrefix("."), !host.hasSuffix(".") else { return nil }
        var clean = URLComponents()
        clean.scheme = "https"
        clean.host = host
        clean.port = parts.port == 443 ? nil : parts.port
        return clean.url
    }

    static func isToken(_ token: String) -> Bool {
        token.hasPrefix("pwc_") && token.utf8.count <= 128
            && token.unicodeScalars.allSatisfy { $0.isASCII && $0.value > 0x20 && $0.value != 0x7f }
    }

    /// The host as a person reads it.
    var host: String { origin.host ?? "" }
}
