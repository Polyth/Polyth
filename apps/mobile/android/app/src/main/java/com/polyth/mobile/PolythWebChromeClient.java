package com.polyth.mobile;

import android.net.Uri;
import android.webkit.PermissionRequest;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

/**
 * Camera and microphone only for the page on screen (GHSA-7h4g-wwcm-g79w).
 * Capacitor 8.6.3 passes a request from any embedded frame on as if the app had
 * asked, so one app-wide permission served every frame. Capacitor 8.7 checks
 * the origin, but trusts allowed hosts only over https, which would take the
 * microphone from the http Link loopback shell.
 */
final class PolythWebChromeClient extends BridgeWebChromeClient {
    private final Bridge bridge;

    PolythWebChromeClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
    }

    @Override
    public void onPermissionRequest(PermissionRequest request) {
        String page = bridge.getWebView().getUrl();
        String asking = PolythNavigationPlugin.origin(request.getOrigin());
        // A sandboxed frame has no origin of its own, so it is refused too.
        if (page == null || asking == null || !asking.equals(PolythNavigationPlugin.origin(Uri.parse(page)))) {
            request.deny();
            return;
        }
        super.onPermissionRequest(request);
    }
}
