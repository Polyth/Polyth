import Foundation

/// The language the app speaks. The person's own choice in the watch app comes
/// first, then the one they chose in Polyth on the paired iPhone, then the
/// watch's. The same code goes to the server (`lang`), so what the server says
/// itself arrives in the same language.
enum WatchLanguage {
    /// The languages Polyth speaks, as the server names them (`LOCALES`).
    static let all = ["en", "uk", "de", "fr", "es", "it", "pl", "pt", "pt-BR", "bg", "ar", "zh-CN"]

    private static let ownKey = "language.own"
    private static let phoneKey = "language.phone"
    private static let lock = NSLock()
    private static var known: (code: String, bundle: Bundle, locale: Locale)?

    /// The person's own choice, nil for "as on the iPhone".
    static var own: String? {
        get { read(ownKey) }
        set { write(ownKey, newValue) }
    }

    /// What Polyth on the iPhone speaks, once it said so.
    static var phone: String? {
        get { read(phoneKey) }
        set { write(phoneKey, newValue) }
    }

    static var code: String { resolved.code }
    static var locale: Locale { resolved.locale }
    static var bundle: Bundle { resolved.bundle }
    static var readsRightToLeft: Bool { code == "ar" }

    /// The language's own name, for the list in Settings.
    static func name(of code: String) -> String {
        let locale = Locale(identifier: folder(code))
        let name = locale.localizedString(forIdentifier: folder(code)) ?? code
        return name.prefix(1).uppercased() + name.dropFirst()
    }

    private static func read(_ key: String) -> String? {
        UserDefaults.standard.string(forKey: key).flatMap { all.contains($0) ? $0 : nil }
    }

    private static func write(_ key: String, _ value: String?) {
        UserDefaults.standard.set(value, forKey: key)
        lock.lock()
        known = nil
        lock.unlock()
    }

    private static var resolved: (code: String, bundle: Bundle, locale: Locale) {
        lock.lock()
        defer { lock.unlock() }
        if let known { return known }
        let code = own ?? phone ?? system
        let folder = folder(code)
        let bundle = Bundle.main.path(forResource: folder, ofType: "lproj").flatMap(Bundle.init(path:)) ?? .main
        // Dates and numbers keep the watch's own habits (a 24-hour clock) when
        // it speaks the same language.
        let watch = Locale.current
        let same = watch.identifier.replacingOccurrences(of: "_", with: "-").lowercased().hasPrefix(folder.prefix(2).lowercased())
        let found = (code: code, bundle: bundle, locale: same ? watch : Locale(identifier: folder))
        known = found
        return found
    }

    /// The first of the watch's languages that Polyth speaks.
    private static var system: String {
        for wanted in Locale.preferredLanguages {
            let tag = wanted.lowercased()
            if tag.hasPrefix("pt-br") { return "pt-BR" }
            if tag.hasPrefix("zh") { return "zh-CN" }
            if let code = all.first(where: { !$0.contains("-") && (tag == $0 || tag.hasPrefix("\($0)-")) }) { return code }
        }
        return "en"
    }

    /// Apple's name for the same language: the folder its strings are in.
    private static func folder(_ code: String) -> String {
        switch code {
        case "zh-CN": return "zh-Hans"
        case "pt": return "pt-PT"
        default: return code
        }
    }
}

/// The words of `key` (English, as in `Localizable.xcstrings`) in the app's
/// language; `%@` and `%lld` take the values in order. Every text of the app
/// goes through here, so a test can check the catalog against the sources.
func tr(_ key: String, _ values: CVarArg...) -> String {
    let format = WatchLanguage.bundle.localizedString(forKey: key, value: nil, table: nil)
    guard !values.isEmpty else { return format }
    // `Int` is 32 bits wide on some watches; `%lld` always reads 64.
    let wide = values.map { value -> CVarArg in (value as? Int).map(Int64.init) ?? value }
    return String(format: format, locale: WatchLanguage.locale, arguments: wide)
}
