import Foundation
#if canImport(Security)
import Security
#endif

/// The few things the app and its watch-face widgets share: the way to the
/// server and the last glance at it. They live in the Keychain under a group of
/// both (`PolythWatch.entitlements`), readable after the watch was unlocked
/// once and never copied to another device.
enum WatchVault {
    enum Item: String {
        /// The route the iPhone handed over.
        case phoneRoute = "route.phone"
        /// The route of a watch connected with a code.
        case codeRoute = "route.code"
        case glance
    }

    static func read<T: Decodable>(_ item: Item, as type: T.Type = T.self) -> T? {
        store.load(item.rawValue).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    static func write<T: Encodable>(_ value: T, to item: Item) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        store.save(data, item.rawValue)
    }

    static func remove(_ item: Item) { store.remove(item.rawValue) }

    /// The way the watch uses now: a code is the person's own decision and goes
    /// before what the iPhone hands over.
    static var route: WatchRoute? { read(.codeRoute) ?? read(.phoneRoute) }

    #if canImport(Security)
    static let store: any WatchStorage = KeychainStorage()
    #else
    static let store: any WatchStorage = MemoryStorage()
    #endif
}

protocol WatchStorage: Sendable {
    func load(_ account: String) -> Data?
    func save(_ data: Data, _ account: String)
    func remove(_ account: String)
}

/// Where no Keychain exists (checks of the app's logic outside a watch).
final class MemoryStorage: WatchStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]

    func load(_ account: String) -> Data? { lock.withLock { items[account] } }
    func save(_ data: Data, _ account: String) { lock.withLock { items[account] = data } }
    func remove(_ account: String) { lock.withLock { items[account] = nil } }
}

#if canImport(Security)
struct KeychainStorage: WatchStorage {
    private static let service = "com.polyth.mobile.watchkitapp.shared"

    /// `<team prefix>com.polyth.mobile.watchkitapp.shared`. Nil in a build that
    /// is not signed (the simulator in CI): the items then stay the app's own.
    private static let group: String? = {
        guard let prefix = Bundle.main.object(forInfoDictionaryKey: "AppIdentifierPrefix") as? String,
              !prefix.isEmpty, !prefix.contains("$(") else { return nil }
        return prefix + service
    }()

    private func query(_ account: String, grouped: Bool = true) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: account,
        ]
        if grouped, let group = Self.group { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    func load(_ account: String) -> Data? {
        for grouped in [true, false] {
            var lookup = query(account, grouped: grouped)
            lookup[kSecReturnData as String] = true
            lookup[kSecMatchLimit as String] = kSecMatchLimitOne
            var item: CFTypeRef?
            if SecItemCopyMatching(lookup as CFDictionary, &item) == errSecSuccess { return item as? Data }
        }
        return nil
    }

    func save(_ data: Data, _ account: String) {
        // Written in place where it can be: a reader never finds a gap.
        if SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecSuccess { return }
        for grouped in [true, false] {
            var item = query(account, grouped: grouped)
            item[kSecValueData as String] = data
            item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let status = SecItemAdd(item as CFDictionary, nil)
            if status == errSecSuccess { return }
            if status == errSecDuplicateItem {
                SecItemUpdate(query(account, grouped: grouped) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
                return
            }
        }
    }

    func remove(_ account: String) {
        for grouped in [true, false] { SecItemDelete(query(account, grouped: grouped) as CFDictionary) }
    }
}
#endif
