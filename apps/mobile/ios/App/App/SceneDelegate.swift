import UIKit
import Foundation
import WebKit
import UserNotifications
import Capacitor

private final class PolythPendingNavigation {
    static let shared = PolythPendingNavigation()

    private let lock = NSLock()
    private var pendingURL: String?

    func remember(_ url: URL?) {
        guard let value = url?.absoluteString, !value.isEmpty else { return }
        lock.lock()
        pendingURL = value
        lock.unlock()
    }

    func consume() -> String? {
        lock.lock()
        defer { lock.unlock() }
        let value = pendingURL
        pendingURL = nil
        return value
    }
}

/// Servers the person connected to by address. capacitor.config.ts lets the
/// WebView load only the Link loopback proxy (127.0.0.1); every other host is
/// handed to the system browser. An origin here is one the person typed on the
/// bundled connection screen, so the WebView may load it as the app. Only the
/// bundled shell can add or remove one: a remote page cannot widen its own
/// reach.
private enum PolythAddressServers {
    private static let key = "polyth.mobile.address-servers.v1"
    private static let limit = 16

    /// scheme://host[:port] for http(s) URLs without credentials, else nil.
    static func origin(of url: URL?) -> String? {
        guard let url,
              let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = url.host?.lowercased(), !host.isEmpty,
              url.user == nil, url.password == nil else { return nil }
        let shownHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        if let port = url.port { return "\(scheme)://\(shownHost):\(port)" }
        return "\(scheme)://\(shownHost)"
    }

    static func all() -> [String] {
        UserDefaults.standard.stringArray(forKey: key) ?? []
    }

    static func contains(_ origin: String) -> Bool {
        all().contains(origin)
    }

    static func add(_ origin: String) {
        let next = [origin] + all().filter { $0 != origin }
        UserDefaults.standard.set(Array(next.prefix(limit)), forKey: key)
    }

    static func remove(_ origin: String) {
        UserDefaults.standard.set(all().filter { $0 != origin }, forKey: key)
    }
}

@objc(PolythNavigationPlugin)
final class PolythNavigationPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "PolythNavigationPlugin"
    let jsName = "PolythNavigation"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "consumePendingUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "allowServer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "forgetServer", returnType: CAPPluginReturnPromise),
    ]

    /// Lets a load of a server the person connected to by address stay in the
    /// WebView. Anything else keeps Capacitor's default policy
    /// (allowNavigation, then the system browser).
    override func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let origin = PolythAddressServers.origin(of: navigationAction.request.url),
              PolythAddressServers.contains(origin) else { return nil }
        return false
    }

    @objc func allowServer(_ call: CAPPluginCall) {
        guard trusted(call) else { return }
        guard let origin = PolythAddressServers.origin(of: URL(string: call.getString("origin") ?? "")) else {
            call.reject("invalid-origin", "invalid-origin")
            return
        }
        PolythAddressServers.add(origin)
        call.resolve(["origin": origin])
    }

    @objc func forgetServer(_ call: CAPPluginCall) {
        guard trusted(call) else { return }
        if let origin = PolythAddressServers.origin(of: URL(string: call.getString("origin") ?? "")) {
            PolythAddressServers.remove(origin)
        }
        call.resolve([:])
    }

    private func trusted(_ call: CAPPluginCall) -> Bool {
        guard let url = webView?.url,
              url.scheme?.lowercased() == "capacitor",
              url.host?.lowercased() == "localhost" else {
            call.reject("forbidden", "forbidden")
            return false
        }
        return true
    }

    @objc func consumePendingUrl(_ call: CAPPluginCall) {
        guard trusted(call) else { return }
        if let url = PolythPendingNavigation.shared.consume() {
            call.resolve(["url": url])
        } else {
            call.resolve([:])
        }
    }
}

/// Reports how the software keyboard is about to move, so the web shell can
/// carry its composer on the keyboard's real curve. UIKit only publishes a
/// private curve id (7) and a nominal duration; the actual timing comes from
/// replaying that curve on an invisible probe view and reading back the Core
/// Animation it produces (a spring, or a bezier timing function). Carries no
/// user data — geometry and timing only.
@objc(PolythKeyboardMotionPlugin)
final class PolythKeyboardMotionPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "PolythKeyboardMotionPlugin"
    let jsName = "PolythKeyboardMotion"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "growWebView", returnType: CAPPluginReturnPromise),
    ]

    private let probe = UIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    private var probeOffset: CGFloat = 0
    /// True while the keyboard's frame ends on screen.
    private var keyboardUp = false
    /// Shrinks a WebView grown by growWebView() again if the keyboard stays.
    private var restoreShrunkWebView: DispatchWorkItem?

    override public func load() {
        // No background: invisible while still a real, animatable view.
        probe.isUserInteractionEnabled = false
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(keyboardWillChangeFrame(_:)),
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func keyboardWillChangeFrame(_ notification: Notification) {
        guard let info = notification.userInfo else { return }
        // Whatever the keyboard does next, the Keyboard plugin sizes the
        // WebView for it: a pending restore would undo that.
        restoreShrunkWebView?.cancel()
        restoreShrunkWebView = nil
        if let end = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue,
           let window = bridge?.webView?.window {
            keyboardUp = window.convert(end, from: nil).minY < window.bounds.height - 1
        }
        let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0
        let curve = (info[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber)?.uintValue ?? 7
        var payload: [String: Any] = [
            "duration": duration * 1000,
            "curve": Int(curve),
            // Wall-clock send time: the web side subtracts it from its own
            // Date.now() to catch up the bridge's delivery delay.
            "sentAt": Date().timeIntervalSince1970 * 1000,
        ]
        if duration > 0 {
            for (key, value) in sampledCurve(duration: duration, curve: curve) {
                payload[key] = value
            }
        }
        notifyListeners("keyboardMotion", data: payload)
    }

    /// Set the WebView back to its keyboard-closed size while the keyboard is
    /// still up. The Keyboard plugin (KeyboardResize.Native) grows it back
    /// only 10 ms after the keyboard has set off, and the page can paint in
    /// the grown area only once it has committed at that size: a docked
    /// composer stood still for about 100 ms while the keyboard fell away
    /// under it. The page asks for the growth before it blurs its editor, so
    /// the keyboard's hide finds the page already laid out behind it. Should
    /// the keyboard stay after all, the WebView shrinks again.
    @objc func growWebView(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let webView = self.bridge?.webView,
                  let window = webView.window,
                  self.keyboardUp
            else {
                call.resolve(["grown": false])
                return
            }
            let shrunk = webView.frame
            let fullHeight = window.bounds.height - shrunk.origin.y
            guard fullHeight - shrunk.height > 1 else {
                call.resolve(["grown": false])
                return
            }
            webView.frame = CGRect(x: shrunk.origin.x, y: shrunk.origin.y, width: shrunk.width, height: fullHeight)
            self.restoreShrunkWebView?.cancel()
            let restore = DispatchWorkItem { [weak self, weak webView] in
                guard let self = self, let webView = webView, self.keyboardUp else { return }
                guard abs(webView.frame.height - fullHeight) < 1 else { return }
                webView.frame = shrunk
            }
            self.restoreShrunkWebView = restore
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: restore)
            call.resolve(["grown": true])
        }
    }

    private func sampledCurve(duration: TimeInterval, curve: UInt) -> [String: Any] {
        guard let host = bridge?.viewController?.view else { return [:] }
        if probe.superview !== host {
            host.insertSubview(probe, at: 0)
        }
        probe.layer.removeAllAnimations()
        probeOffset = probeOffset == 0 ? 1 : 0
        let target = probeOffset
        UIView.animate(
            withDuration: duration,
            delay: 0,
            options: [UIView.AnimationOptions(rawValue: curve << 16), .beginFromCurrentState],
            animations: { self.probe.frame.origin.y = target },
            completion: nil
        )
        let animation = probe.layer.animation(forKey: "position")
        probe.layer.removeAllAnimations()
        if let spring = animation as? CASpringAnimation {
            return [
                "spring": [
                    "mass": Double(spring.mass),
                    "stiffness": Double(spring.stiffness),
                    "damping": Double(spring.damping),
                    "initialVelocity": Double(spring.initialVelocity),
                ],
                "animationDuration": spring.duration * 1000,
            ]
        }
        if let basic = animation as? CABasicAnimation, let timing = basic.timingFunction {
            var first: [Float] = [0, 0]
            var second: [Float] = [0, 0]
            timing.getControlPoint(at: 1, values: &first)
            timing.getControlPoint(at: 2, values: &second)
            return [
                "bezier": [first[0], first[1], second[0], second[1]].map { Double($0) },
                "animationDuration": basic.duration * 1000,
            ]
        }
        return [:]
    }
}

/// Reports whether Low Power Mode is on, so the web shell can drop entrances
/// that stutter while the phone saves battery. `getState` answers the current
/// value; `powerStateChange` reports each switch. Carries no user data — one
/// system flag only.
@objc(PolythPowerStatePlugin)
final class PolythPowerStatePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "PolythPowerStatePlugin"
    let jsName = "PolythPowerState"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(powerStateDidChange(_:)),
            name: .NSProcessInfoPowerStateDidChange,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    private func state() -> [String: Any] {
        ["lowPowerMode": ProcessInfo.processInfo.isLowPowerModeEnabled]
    }

    @objc func getState(_ call: CAPPluginCall) {
        call.resolve(state())
    }

    @objc private func powerStateDidChange(_ notification: Notification) {
        // Posted on a background queue.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.notifyListeners("powerStateChange", data: self.state())
        }
    }
}

/// Keeps a page WebKit killed from staying blank. Capacitor answers a killed
/// web content process with reload() and a failed load with its optional error
/// page, which this app does not have. When iOS ended the open server's page
/// in the background and the reload could not reach the Link proxy (its
/// listener was still coming back after the suspension), the WebView stayed
/// a blank white page with nothing on it to recover from. This delegate sits in
/// front of Capacitor's: every message it does not implement goes to Capacitor
/// unchanged, and the ones it does implement call Capacitor first. Such a page
/// goes to the Connection Hub, which opens the server again over a fresh
/// connection (`?resume=1`, at most once a minute, then the hub's server list).
final class PolythPageRecovery: NSObject, WKNavigationDelegate {
    private let capacitor: WKNavigationDelegate
    /// Main thread only: the open server's page was killed and no document
    /// has replaced it yet.
    private var serverPageLost = false

    init(forwardingTo capacitor: WKNavigationDelegate) {
        self.capacitor = capacitor
        super.init()
    }

    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || capacitor.responds(to: aSelector)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        capacitor.responds(to: aSelector) ? capacitor : super.forwardingTarget(for: aSelector)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        serverPageLost = webView.url?.scheme?.lowercased() == "http" && webView.url?.host == "127.0.0.1"
        capacitor.webViewWebContentProcessDidTerminate?(webView)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        serverPageLost = false
        capacitor.webView?(webView, didCommit: navigation)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        capacitor.webView?(webView, didFailProvisionalNavigation: navigation, withError: error)
        guard serverPageLost, !Self.superseded(error),
              let hub = URL(string: "capacitor://localhost?resume=1") else { return }
        serverPageLost = false
        webView.load(URLRequest(url: hub))
    }

    /// Another load replaced this one, or a navigation policy stopped it:
    /// something else already decided what the WebView shows next.
    private static func superseded(_ error: Error) -> Bool {
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled { return true }
        // WebKitErrorFrameLoadInterruptedByPolicyChange
        return failure.domain == "WebKitErrorDomain" && failure.code == 102
    }
}

/// Keeps embedded frames away from the native side (GHSA-7h4g-wwcm-g79w).
/// WebKit exposes the "bridge" handler to every frame, sandboxed iframes
/// included, and Capacitor 8.6.3 answers all of them. Only the main frame is
/// the shell; Capacitor injects its JavaScript there alone, so nothing
/// legitimate is lost. Capacitor 8.7 has its own check, but trusts allowed
/// hosts only over https, which locks out the http Link loopback shell.
/// UI requests this class does not implement go to Capacitor unchanged.
final class PolythFrameGate: NSObject, WKScriptMessageHandler, WKUIDelegate {
    private static let handlerName = "bridge"
    private let capacitor: WebViewDelegationHandler

    private init(_ capacitor: WebViewDelegationHandler) {
        self.capacitor = capacitor
        super.init()
    }

    /// Call from capacitorDidLoad, before the first page loads. The content
    /// controller keeps the gate alive (uiDelegate is weak) until Capacitor's
    /// own cleanUp removes the handler by name.
    static func install(on webView: WKWebView?) {
        guard let webView, let capacitor = webView.uiDelegate as? WebViewDelegationHandler else {
            // No gate means an open bridge: stop here, not on someone's phone.
            fatalError("Capacitor's WebView delegate changed; PolythFrameGate cannot protect the bridge")
        }
        let gate = PolythFrameGate(capacitor)
        capacitor.contentController.removeScriptMessageHandler(forName: handlerName)
        capacitor.contentController.add(gate, name: handlerName)
        webView.uiDelegate = gate
    }

    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || capacitor.responds(to: aSelector)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        capacitor.responds(to: aSelector) ? capacitor : super.forwardingTarget(for: aSelector)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame else { return }
        capacitor.userContentController(userContentController, didReceive: message)
    }

    /// iOS asks the person before an embedded frame gets the camera or microphone.
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
    ) {
        decisionHandler(frame.isMainFrame ? .grant : .prompt)
    }

    /// Capacitor answers cookie reads and writes through window.prompt.
    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (String?) -> Void
    ) {
        guard frame.isMainFrame else {
            completionHandler(nil)
            return
        }
        capacitor.webView(webView, runJavaScriptTextInputPanelWithPrompt: prompt, defaultText: defaultText,
                          initiatedByFrame: frame, completionHandler: completionHandler)
    }
}

final class PolythRootBridgeViewController: CAPBridgeViewController {
    private var pageCanvasObservation: NSKeyValueObservation?
    private var pageLoadingObservation: NSKeyValueObservation?
    /// WKWebView holds its navigation delegate weakly.
    private var pageRecovery: PolythPageRecovery?

    /// WebKit can hand a freshly loaded document a zero safe area and keep it
    /// until the WebView's next visible-rect update. Device report 2026-11-10
    /// (1.2.325 and 1.2.327): on launch the shell's top controls sat under the
    /// status bar, and they moved into place only after the keyboard resized
    /// the WebView or a navigation scrolled it. Changing the WebView's frame
    /// makes WebKit send the page its current insets again; the frame is put
    /// back in the same pass, so no layout is visible.
    ///
    /// Never call this from viewSafeAreaInsetsDidChange: the WebView is this
    /// controller's root view, so moving its frame changes its safe area and
    /// calls that hook again. 1.2.329 did, and recursed until it crashed at
    /// launch. The flag keeps any other re-entry out as well.
    private var refreshingPageSafeArea = false

    private func refreshPageSafeArea() {
        guard !refreshingPageSafeArea, let webView, webView.window != nil else { return }
        refreshingPageSafeArea = true
        defer { refreshingPageSafeArea = false }
        let frame = webView.frame
        webView.frame = frame.insetBy(dx: 0, dy: 0.5)
        webView.frame = frame
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        refreshPageSafeArea()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        // The web app owns safe-area spacing. Clear any UIKit/plug-in inset so
        // the WKWebView canvas itself reaches behind the status bar and the
        // selected workspace background can paint there; controls still use
        // CSS --safe-top to stay below the Dynamic Island/notch.
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        webView?.scrollView.contentInset = .zero
        webView?.scrollView.scrollIndicatorInsets = .zero
        // iOS 26+ draws a scroll edge effect (a blurred, tinted band) over a
        // scroll view's content under the status bar and home indicator. Here
        // it lay over the page, the launch veil included, as a grey band at
        // the top. The page paints its own chrome behind the bars, so the
        // system band is never wanted.
        if #available(iOS 26.0, *), let scroll = webView?.scrollView {
            scroll.topEdgeEffect.isHidden = true
            scroll.bottomEdgeEffect.isHidden = true
            scroll.leftEdgeEffect.isHidden = true
            scroll.rightEdgeEffect.isHidden = true
        }
        // Wherever the page has not painted yet, WKWebView shows its scroll
        // view's background. The keyboard plugin (KeyboardResize.Native) grows
        // the WebView back to full height 10 ms after keyboardWillHide, and the
        // strip the keyboard uncovers stays empty until the page commits a
        // frame at the new size: Capacitor's launch colour (`backgroundColor`,
        // the brand night) showed there as a navy band the keyboard's height,
        // after the keyboard had gone. The background takes the colour the page
        // paints under itself (its canvas), so a late frame reads as the page;
        // until the first page reports one, the launch colour stays.
        pageCanvasObservation = webView?.observe(\.underPageBackgroundColor, options: [.new]) { observed, _ in
            guard let canvas = observed.underPageBackgroundColor, canvas.cgColor.alpha > 0 else { return }
            observed.backgroundColor = canvas
            observed.scrollView.backgroundColor = canvas
        }
        // Every finished load (the bundled page, then the Link shell) gets the
        // current safe area once it has a document to give it to.
        pageLoadingObservation = webView?.observe(\.isLoading, options: [.new]) { [weak self] observed, _ in
            guard !observed.isLoading else { return }
            DispatchQueue.main.async { self?.refreshPageSafeArea() }
        }
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        PolythFrameGate.install(on: webView)
        // Before the first page loads: WebKit reads which messages its
        // navigation delegate answers when the delegate is assigned.
        if let webView, let capacitor = webView.navigationDelegate {
            let recovery = PolythPageRecovery(forwardingTo: capacitor)
            pageRecovery = recovery
            webView.navigationDelegate = recovery
        }
        bridge?.registerPluginInstance(PolythLinkPlugin())
        bridge?.registerPluginInstance(PolythNavigationPlugin())
        bridge?.registerPluginInstance(PolythKeyboardMotionPlugin())
        bridge?.registerPluginInstance(PolythPowerStatePlugin())
        bridge?.registerPluginInstance(PolythAppIconPlugin())
        bridge?.registerPluginInstance(PolythLiveActivityPlugin())
        bridge?.registerPluginInstance(PolythAudioCapturePlugin())
        bridge?.registerPluginInstance(PolythPushPlugin.shared)
        PolythPushPlugin.shared.installNotificationDelegate()
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        // Scene-based cold launches surface a notification action here rather
        // than reliably through AppDelegate launch options. Receipt alone is
        // still inert; only this user-selected response records an open.
        // A button press is handled by didReceive, which knows the action; only a plain tap opens here.
        if let response = connectionOptions.notificationResponse, response.actionIdentifier == UNNotificationDefaultActionIdentifier {
            PolythPushPlugin.shared.recordTapped(response.notification.request.content.userInfo)
        }

        if let url = connectionOptions.urlContexts.first?.url {
            PolythPendingNavigation.shared.remember(url)
        } else if let url = connectionOptions.userActivities.first?.webpageURL {
            PolythPendingNavigation.shared.remember(url)
        }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = PolythRootBridgeViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        PolythPendingNavigation.shared.remember(URLContexts.first?.url)
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        PolythPendingNavigation.shared.remember(userActivity.webpageURL)
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
