import AuthenticationServices

/// Opens a web page on the watch itself. The system offers its small browser
/// only as a sign-in sheet; here nobody signs in and nothing is kept.
@MainActor
enum WebPage {
    private static var shown: ASWebAuthenticationSession?

    static func open(_ url: URL) {
        shown?.cancel()
        let page = ASWebAuthenticationSession(url: url, callbackURLScheme: nil) { _, _ in
            Task { @MainActor in shown = nil }
        }
        page.prefersEphemeralWebBrowserSession = true
        shown = page
        page.start()
    }
}
