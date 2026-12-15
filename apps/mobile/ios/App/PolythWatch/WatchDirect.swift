import Foundation
import Security

/// Where the watch reaches the server by itself: the server's public HTTPS
/// origin and the token the server issued for this watch through the paired
/// iPhone (`POST /api/tunnel/companion`). The token speaks for that iPhone,
/// reaches only `/api/watch/*` and one notification read, and stops working
/// when the iPhone is revoked.
struct DirectRoute: Codable, Equatable {
    /// Which of the iPhone's servers this is (an opaque key from the phone).
    let server: String
    let origin: URL
    let token: String
}

/// Why a direct request did not produce an answer.
enum DirectFailure: Error {
    /// No network path to the server: the caller tries the iPhone instead.
    case unreachable
    /// The server no longer accepts the token (401): drop it and ask again.
    case refused
    /// The server answered with this status.
    case status(Int)
}

/// The watch's own HTTPS route to the server, used before the iPhone relay.
/// It holds no identity of the iPhone: only what the phone handed over.
final class WatchDirect {
    static let shared = WatchDirect()

    private let lock = NSLock()
    private var cached: DirectRoute??
    private let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 75
        configuration.waitsForConnectivity = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration)
    }()

    var route: DirectRoute? {
        lock.lock()
        defer { lock.unlock() }
        if let cached { return cached }
        let loaded = Self.load()
        cached = .some(loaded)
        return loaded
    }

    func store(_ route: DirectRoute) {
        lock.lock()
        defer { lock.unlock() }
        cached = .some(route)
        Self.save(route)
    }

    func forget() {
        lock.lock()
        defer { lock.unlock() }
        cached = .some(nil)
        Self.remove()
    }

    // MARK: Requests

    func exchange(_ route: DirectRoute, method: String, path: String, contentType: String?, body: Data?, timeout: TimeInterval = 15) async throws -> Data {
        guard let url = Self.url(route.origin, path) else { throw DirectFailure.unreachable }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("Bearer \(route.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        let data: Data
        let response: URLResponse
        do {
            if let body {
                (data, response) = try await session.upload(for: request, from: body)
            } else {
                (data, response) = try await session.data(for: request)
            }
        } catch {
            throw DirectFailure.unreachable
        }
        // A redirect or a page from something in between is not the server.
        guard let http = response as? HTTPURLResponse, http.url?.host == url.host else {
            throw DirectFailure.unreachable
        }
        if http.statusCode == 401 { throw DirectFailure.refused }
        guard (200..<300).contains(http.statusCode) else { throw DirectFailure.status(http.statusCode) }
        return data
    }

    /// `origin` + an absolute path that may carry a query (`?before=12`).
    private static func url(_ origin: URL, _ path: String) -> URL? {
        guard origin.scheme == "https", path.hasPrefix("/") else { return nil }
        return URL(string: path, relativeTo: origin)?.absoluteURL
    }

    // MARK: Keychain

    private static let service = "com.polyth.mobile.watchkitapp.direct"
    private static let account = "route"

    private static var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private static func load() -> DirectRoute? {
        var lookup = query
        lookup[kSecReturnData as String] = true
        lookup[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(lookup as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let route = try? JSONDecoder().decode(DirectRoute.self, from: data),
              route.origin.scheme == "https" else { return nil }
        return route
    }

    private static func save(_ route: DirectRoute) {
        guard let data = try? JSONEncoder().encode(route) else { return }
        remove()
        var item = query
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(item as CFDictionary, nil)
    }

    private static func remove() {
        SecItemDelete(query as CFDictionary)
    }
}
