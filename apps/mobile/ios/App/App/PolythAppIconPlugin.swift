import Foundation
import UIKit
import Capacitor

/// Switches the home-screen icon (Settings > Appearance > App icon) through
/// iOS alternate icons: `AppIconFlat` and `AppIconMono` are extra app-icon sets
/// in Assets.xcassets (ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES); the
/// primary `AppIcon` is "original". The mono set has a dark appearance, so iOS
/// 18+ follows the system theme by itself. iOS shows its own "You have changed
/// the icon" alert; that cannot be turned off.
///
/// Carries no user data: one of three fixed names in, one out. Only the
/// bundled shell or the page on the current Polyth Link proxy may call it
/// (the same gate as PolythLiveActivityPlugin).
@objc(PolythAppIconPlugin)
final class PolythAppIconPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "PolythAppIconPlugin"
    let jsName = "PolythAppIcon"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getIcon", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setIcon", returnType: CAPPluginReturnPromise),
    ]

    /// Web name -> alternate icon name (nil is the primary icon).
    private static let alternates: [String: String?] = [
        "original": nil,
        "flat": "AppIconFlat",
        "mono": "AppIconMono",
    ]

    private func trusted(_ call: CAPPluginCall) -> Bool {
        let url = webView?.url
        let bundled = url?.scheme?.lowercased() == "capacitor" && url?.host?.lowercased() == "localhost"
        guard bundled || PolythLinkPlugin.ownsCurrentProxy(url) else {
            call.reject("forbidden", "forbidden")
            return false
        }
        return true
    }

    private static func currentName() -> String {
        switch UIApplication.shared.alternateIconName {
        case "AppIconFlat": return "flat"
        case "AppIconMono": return "mono"
        default: return "original"
        }
    }

    @objc func getIcon(_ call: CAPPluginCall) {
        guard trusted(call) else { return }
        DispatchQueue.main.async {
            call.resolve([
                "supported": UIApplication.shared.supportsAlternateIcons,
                "icon": Self.currentName(),
            ])
        }
    }

    @objc func setIcon(_ call: CAPPluginCall) {
        guard trusted(call) else { return }
        guard let wanted = call.getString("icon"), let alternate = Self.alternates[wanted] else {
            call.reject("invalid-icon", "invalid-icon")
            return
        }
        DispatchQueue.main.async {
            let application = UIApplication.shared
            guard application.supportsAlternateIcons else {
                call.reject("unsupported", "unsupported")
                return
            }
            if application.alternateIconName == alternate {
                call.resolve(["icon": wanted])
                return
            }
            application.setAlternateIconName(alternate) { error in
                if error != nil {
                    call.reject("icon-unavailable", "icon-unavailable")
                } else {
                    call.resolve(["icon": wanted])
                }
            }
        }
    }
}
