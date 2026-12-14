package com.polyth.mobile;

import android.content.ComponentName;
import android.content.pm.PackageManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Switches the launcher icon (Settings > Appearance > App icon). The launcher
 * entries are three {@code activity-alias} elements in the manifest, one per
 * artwork; exactly one is enabled. The "mono" artwork also carries a
 * monochrome layer, so Android 13+ themed icons follow the system theme.
 * Carries no user data: one of three fixed names in, one out, so like
 * PolythPowerStatePlugin it takes calls from the bundled shell and from a page
 * on the Polyth Link proxy alike (the Settings page runs on either). Mirrors PolythAppIconPlugin
 * on iOS (alternate icons).
 *
 * Android may restart the launcher or take a moment to redraw it after the
 * switch; the app itself is not killed.
 */
@CapacitorPlugin(name = "PolythAppIcon")
public class PolythAppIconPlugin extends Plugin {
    // Class names are relative to the manifest namespace, not the (possibly
    // suffixed) application id, so they are spelled in full.
    private static final String[] NAMES = {"original", "flat", "mono"};
    private static final String[] ALIASES = {
        "com.polyth.mobile.IconOriginal",
        "com.polyth.mobile.IconFlat",
        "com.polyth.mobile.IconMono",
    };

    private ComponentName alias(int index) {
        return new ComponentName(getContext(), ALIASES[index]);
    }

    /** The enabled alias; the original one when none was ever switched. */
    private String current() {
        PackageManager packages = getContext().getPackageManager();
        for (int index = 1; index < ALIASES.length; index++) {
            if (packages.getComponentEnabledSetting(alias(index)) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED) {
                return NAMES[index];
            }
        }
        return NAMES[0];
    }

    @PluginMethod
    public void getIcon(PluginCall call) {
        JSObject result = new JSObject();
        result.put("supported", true);
        result.put("icon", current());
        call.resolve(result);
    }

    @PluginMethod
    public void setIcon(PluginCall call) {
        String wanted = call.getString("icon");
        int target = -1;
        for (int index = 0; index < NAMES.length; index++) {
            if (NAMES[index].equals(wanted)) target = index;
        }
        if (target < 0) {
            call.reject("invalid-icon", "invalid-icon");
            return;
        }
        PackageManager packages = getContext().getPackageManager();
        try {
            // Enable the new entry before disabling the others, so the launcher
            // never has no entry for the app.
            packages.setComponentEnabledSetting(
                alias(target), PackageManager.COMPONENT_ENABLED_STATE_ENABLED, PackageManager.DONT_KILL_APP);
            for (int index = 0; index < ALIASES.length; index++) {
                if (index == target) continue;
                packages.setComponentEnabledSetting(
                    alias(index), PackageManager.COMPONENT_ENABLED_STATE_DISABLED, PackageManager.DONT_KILL_APP);
            }
        } catch (RuntimeException error) {
            call.reject("icon-unavailable", "icon-unavailable");
            return;
        }
        JSObject result = new JSObject();
        result.put("icon", NAMES[target]);
        call.resolve(result);
    }
}
