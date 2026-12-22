import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");

test("Android packages the Polyth Link cdylib with a resolvable SONAME", async () => {
  const [cmake, buildScript, rust] = await Promise.all([
    read("../android/app/src/main/cpp/CMakeLists.txt"),
    read("../../../crates/polyth-link-uniffi/build.rs"),
    read("../android/app/src/main/java/com/polyth/mobile/PolythLinkRust.java"),
  ]);

  // Cargo emits no SONAME for cdylibs. Without one the linker records the
  // build-host jniLibs path in DT_NEEDED and loadLibrary fails on-device.
  assert.match(buildScript,
    /rustc-cdylib-link-arg=-Wl,-soname,libpolyth_link_uniffi\.so/);
  assert.match(cmake, /IMPORTED_SONAME\s+"libpolyth_link_uniffi\.so"/);

  // A native load failure must degrade to the documented unavailable state
  // instead of escaping on a worker thread and ending the process.
  assert.match(rust, /catch \(Throwable error\)/);
  assert.match(rust, /static boolean isAvailable\(\)/);
});

// The link's handshake runs beside the WebView and the connection screen
// loading, not after them. `prestart` in the native client is what lets the
// screen's own `connect` wait for that attempt; a plain `connect` here would be
// cancelled and dialed again by the screen's.
test("Android starts the last server's link when the plugin loads", async () => {
  const plugin = await read("../android/app/src/main/java/com/polyth/mobile/PolythLinkPlugin.java");
  const load = plugin.slice(plugin.indexOf("public void load()"), plugin.indexOf("private void prestartLastConnection()"));
  assert.match(load, /prestartLastConnection\(\);/);
  const prestart = plugin.slice(plugin.indexOf("private void prestartLastConnection()"), plugin.indexOf("protected void handleOnResume()"));
  assert.match(prestart, /invoke\("prestart", new JSObject\(\)\.put\("connectionId", connectionId\), secret\)/);
  // Neither executor: a handshake that hangs must not hold the plugin's calls
  // or the foreground status reads behind it.
  assert.doesNotMatch(prestart, /executor\.execute|controlExecutor\.execute/);
});

// The bundled page asks for the launch session before it renders anything. It
// must get one that already exists and never start a connect of its own: that
// stays the connection screen's, with its errors and its cancel.
test("Android hands the launch session to the bundled page only", async () => {
  const plugin = await read("../android/app/src/main/java/com/polyth/mobile/PolythLinkPlugin.java");
  const method = plugin.slice(plugin.indexOf("public void openPrestarted(PluginCall call)"), plugin.indexOf("public void recoverConnection(PluginCall call)"));
  assert.match(method, /if \(!trusted\(call\)\) return;/);
  assert.match(method, /invokeObject\("launch", new JSObject\(\)\.put\("connectionId", connectionId\), null\)/);
  assert.match(method, /rememberTransport\(connectionId, result\);/);
  assert.doesNotMatch(method, /secureStore|"connect"/);
});

test("Android embedded frames cannot write app cookies or use the camera and microphone", async () => {
  const [activity, chrome, cookies, config] = await Promise.all([
    read("../android/app/src/main/java/com/polyth/mobile/MainActivity.java"),
    read("../android/app/src/main/java/com/polyth/mobile/PolythWebChromeClient.java"),
    readFile(join(dirname(createRequire(import.meta.url).resolve("@capacitor/android/package.json")),
      "capacitor/src/main/java/com/getcapacitor/plugin/CapacitorCookies.java"), "utf8"),
    read("../capacitor.config.ts"),
  ]);
  const name = /addJavascriptInterface\(this, "(\w+)"\)/.exec(cookies)?.[1];
  assert.ok(name, "Capacitor still registers its cookie interface");
  assert.ok(activity.includes(`removeJavascriptInterface("${name}")`));
  assert.doesNotMatch(config, /CapacitorCookies/, "enabling the cookie patch needs the interface back");
  assert.match(activity, /super\.onCreate\(savedInstanceState\);\s+gateEmbeddedFrames\(\);/);
  assert.match(activity, /setWebChromeClient\(new PolythWebChromeClient\(getBridge\(\)\)\)/);
  assert.match(chrome, /!asking\.equals\(PolythNavigationPlugin\.origin\(Uri\.parse\(page\)\)\)\) \{\s+request\.deny\(\);\s+return;\s+\}\s+super\.onPermissionRequest\(request\);/);
});
