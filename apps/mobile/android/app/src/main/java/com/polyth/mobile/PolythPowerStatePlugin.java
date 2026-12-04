package com.polyth.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.PowerManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Reports whether Battery Saver is on, so the web shell can drop entrances
 * that stutter while the phone saves battery. {@code getState} answers the
 * current value; {@code powerStateChange} reports each switch. Carries no user
 * data, one system flag only. Mirrors PolythPowerStatePlugin on iOS (Low Power
 * Mode).
 */
@CapacitorPlugin(name = "PolythPowerState")
public class PolythPowerStatePlugin extends Plugin {
    private BroadcastReceiver receiver;

    private JSObject state() {
        PowerManager power = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        JSObject result = new JSObject();
        result.put("lowPowerMode", power != null && power.isPowerSaveMode());
        return result;
    }

    @Override
    public void load() {
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                notifyListeners("powerStateChange", state());
            }
        };
        // A protected system broadcast, so the receiver needs no export flag.
        getContext().registerReceiver(receiver, new IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED));
    }

    @Override
    protected void handleOnDestroy() {
        if (receiver != null) {
            try {
                getContext().unregisterReceiver(receiver);
            } catch (IllegalArgumentException ignored) {}
            receiver = null;
        }
    }

    @PluginMethod
    public void getState(PluginCall call) {
        call.resolve(state());
    }
}
