import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");

test("both apps report battery saving through one PolythPowerState plugin", async () => {
  const [scene, plugin, activity] = await Promise.all([
    read("../ios/App/App/SceneDelegate.swift"),
    read("../android/app/src/main/java/com/polyth/mobile/PolythPowerStatePlugin.java"),
    read("../android/app/src/main/java/com/polyth/mobile/MainActivity.java"),
  ]);
  // iOS: Low Power Mode, read on demand and on every switch.
  assert.match(scene, /bridge\?\.registerPluginInstance\(PolythPowerStatePlugin\(\)\)/);
  assert.match(scene, /let jsName = "PolythPowerState"/);
  assert.match(scene, /CAPPluginMethod\(name: "getState", returnType: CAPPluginReturnPromise\)/);
  assert.match(scene, /name: \.NSProcessInfoPowerStateDidChange/);
  assert.match(scene, /"lowPowerMode": ProcessInfo\.processInfo\.isLowPowerModeEnabled/);
  assert.match(scene, /notifyListeners\("powerStateChange", data: self\.state\(\)\)/);
  // Android: Battery Saver, same plugin name, method and event.
  assert.match(activity, /registerPlugin\(PolythPowerStatePlugin\.class\);/);
  assert.match(plugin, /@CapacitorPlugin\(name = "PolythPowerState"\)/);
  assert.match(plugin, /power\.isPowerSaveMode\(\)/);
  assert.match(plugin, /PowerManager\.ACTION_POWER_SAVE_MODE_CHANGED/);
  assert.match(plugin, /notifyListeners\("powerStateChange", state\(\)\)/);
  assert.match(plugin, /unregisterReceiver\(receiver\)/);
});

test("the bridge forwards battery saving at install, on each switch and on every resume", async () => {
  const bridge = await read("../src/nativeBridge.ts");
  assert.match(bridge, /registerPlugin<\{[\s\S]*?getState\(\): Promise<PowerStateEvent>;[\s\S]*?\}>\("PolythPowerState"\)/);
  assert.match(bridge, /if \(callbacks\.setLowPowerMode && Capacitor\.isPluginAvailable\("PolythPowerState"\)\)/);
  // Only a literal `true` turns it on; anything else from an old or odd build is off.
  assert.match(bridge, /setLowPowerMode\(event\?\.lowPowerMode === true\)/);
  // A late answer from a disposed installation is dropped.
  assert.match(bridge, /const applyPowerState = [\s\S]*?if \(!installed \|\| generation !== installationGeneration\) return;/);
  assert.match(bridge, /retainNativeListener\(generation, PowerState\.addListener\("powerStateChange", applyPowerState\)\)/);
  assert.match(bridge, /callbacks\.setForeground\(isActive\);\s*if \(isActive\) refreshPowerState\(\);/);
});
