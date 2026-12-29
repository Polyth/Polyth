import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// One request to the server, whichever way it travels.
struct WatchCall {
    var method = "GET"
    /// Starts with a slash; the query is kept apart.
    let path: String
    var query: [(String, String)] = []
    var body: Data?
    var contentType: String?
    /// How long an answer may take once the server is reached.
    var timeout: TimeInterval = 12
    /// Milliseconds the server may hold the request until something changes.
    /// Only the direct way can wait; the iPhone answers at once.
    var hold = 0

    func target(holding: Bool) -> String {
        var pairs = query
        if holding, hold > 0 { pairs.append(("wait", String(hold))) }
        guard !pairs.isEmpty else { return path }
        return path + "?" + pairs.map { "\(Self.escape($0.0))=\(Self.escape($0.1))" }.joined(separator: "&")
    }

    static func escape(_ value: String) -> String {
        var allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        allowed.insert(charactersIn: "-_.~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }
}

struct WatchAnswer {
    let status: Int
    let body: Data

    var ok: Bool { (200..<300).contains(status) }
    /// The server's own word for a refusal (`{"error": "conflict"}`).
    var refusal: String? { (try? JSONDecoder().decode(Refusal.self, from: body))?.error }
    /// Polyth said this itself: it answers in JSON and names every refusal. A
    /// tunnel, proxy or firewall in front of it answers with a page of its own.
    var fromServer: Bool { ok ? body.first == UInt8(ascii: "{") : refusal != nil }
}

/// The server did not answer: no network, a wrong address, or something in
/// between that is not Polyth.
struct NoAnswer: Error {}

/// Sends one request over HTTPS. The app and the watch-face widgets share it.
protocol WatchTransport: Sendable {
    func send(_ call: WatchCall, to origin: URL, token: String?) async throws -> WatchAnswer
}

struct WatchHTTP: WatchTransport {
    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        #if !canImport(FoundationNetworking)
        // The watch may still be waking its Wi-Fi or cellular: a request waits
        // for it instead of failing at once. `send` bounds the whole wait.
        configuration.waitsForConnectivity = true
        #endif
        configuration.timeoutIntervalForResource = 90
        return URLSession(configuration: configuration)
    }()

    func send(_ call: WatchCall, to origin: URL, token: String?) async throws -> WatchAnswer {
        guard let url = URL(string: call.target(holding: true), relativeTo: origin)?.absoluteURL, url.host == origin.host else {
            throw NoAnswer()
        }
        let limit = call.timeout + Double(call.hold) / 1000
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: limit)
        request.httpMethod = call.method
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("PolythWatch", forHTTPHeaderField: "User-Agent")
        if let type = call.contentType { request.setValue(type, forHTTPHeaderField: "Content-Type") }
        request.httpBody = call.body
        let ready = request
        let (data, response) = try await bounded(limit) { try await Self.session.data(for: ready) }
        // A redirect or a page from something in between is not the server.
        guard let http = response as? HTTPURLResponse, http.url?.host == url.host else { throw NoAnswer() }
        return WatchAnswer(status: http.statusCode, body: data)
    }

    /// `work`, or `NoAnswer` once `seconds` have passed.
    private func bounded<T: Sendable>(_ seconds: TimeInterval, _ work: @escaping @Sendable () async throws -> T) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask { try await work() }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                throw NoAnswer()
            }
            defer { group.cancelAll() }
            do {
                guard let first = try await group.next() else { throw NoAnswer() }
                return first
            } catch {
                try Task.checkCancellation()
                throw NoAnswer()
            }
        }
    }
}
