package com.polyth.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.URI;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

@CapacitorPlugin(name = "PolythNavigation")
public class PolythNavigationPlugin extends Plugin {
    /**
     * Servers the person connected to by address. capacitor.config.ts lets the
     * WebView load only the Link loopback proxy (127.0.0.1); every other host
     * is handed to the system browser. An origin here is one the person typed
     * on the bundled connection screen, so the WebView may load it as the app.
     * Only the bundled shell can add or remove one: a remote page cannot widen
     * its own reach.
     */
    private static final String PREFS = "polyth_navigation";
    private static final String SERVERS_KEY = "address_servers_v1";
    private static final int SERVER_LIMIT = 16;

    private boolean trusted(PluginCall call) {
        try {
            String raw = PolythLinkOrigin.currentUrl(getBridge());
            URI url = URI.create(raw == null ? "" : raw);
            if ("https".equalsIgnoreCase(url.getScheme())
                    && "localhost".equalsIgnoreCase(url.getHost())
                    && url.getPort() == -1) {
                return true;
            }
        } catch (Exception ignored) {}
        call.reject("forbidden", "forbidden");
        return false;
    }

    /** scheme://host[:port] for http(s) URLs without credentials, else null. */
    static String origin(Uri url) {
        if (url == null) return null;
        String scheme = url.getScheme() == null ? "" : url.getScheme().toLowerCase(Locale.ROOT);
        String host = url.getHost() == null ? "" : url.getHost().toLowerCase(Locale.ROOT);
        if (!("https".equals(scheme) || "http".equals(scheme)) || host.isEmpty()) return null;
        if (url.getUserInfo() != null) return null;
        String shownHost = host.contains(":") && !host.startsWith("[") ? "[" + host + "]" : host;
        int port = url.getPort();
        return port == -1 ? scheme + "://" + shownHost : scheme + "://" + shownHost + ":" + port;
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private List<String> servers() {
        List<String> list = new ArrayList<>();
        String stored = prefs().getString(SERVERS_KEY, "");
        if (stored == null || stored.isEmpty()) return list;
        for (String origin : stored.split("\n")) {
            if (!origin.isEmpty()) list.add(origin);
        }
        return list;
    }

    private void saveServers(List<String> list) {
        prefs().edit().putString(SERVERS_KEY, String.join("\n", list)).apply();
    }

    /**
     * Lets a load of a server the person connected to by address stay in the
     * WebView. Anything else keeps Capacitor's default policy (allowNavigation,
     * then the system browser).
     */
    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        String origin = origin(url);
        if (origin == null || !servers().contains(origin)) return null;
        return false;
    }

    @PluginMethod
    public void consumePendingUrl(PluginCall call) {
        if (!trusted(call)) return;
        String url = MainActivity.consumePendingUrl();
        JSObject result = new JSObject();
        if (url != null && !url.isEmpty()) result.put("url", url);
        call.resolve(result);
    }

    @PluginMethod
    public void allowServer(PluginCall call) {
        if (!trusted(call)) return;
        String origin = origin(Uri.parse(call.getString("origin", "")));
        if (origin == null) {
            call.reject("invalid-origin", "invalid-origin");
            return;
        }
        List<String> next = new ArrayList<>();
        next.add(origin);
        for (String existing : servers()) {
            if (!existing.equals(origin) && next.size() < SERVER_LIMIT) next.add(existing);
        }
        saveServers(next);
        JSObject result = new JSObject();
        result.put("origin", origin);
        call.resolve(result);
    }

    @PluginMethod
    public void forgetServer(PluginCall call) {
        if (!trusted(call)) return;
        String origin = origin(Uri.parse(call.getString("origin", "")));
        if (origin != null) {
            List<String> next = servers();
            next.remove(origin);
            saveServers(next);
        }
        call.resolve();
    }
}
