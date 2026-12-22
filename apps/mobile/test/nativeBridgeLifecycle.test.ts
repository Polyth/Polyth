import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("late native listener handles remove themselves after bridge disposal", async () => {
  const source = await readFile(new URL("../src/nativeBridge.ts", import.meta.url), "utf8");

  assert.match(source, /generation !== installationGeneration/);
  assert.match(source, /void handle\.remove\(\);/);
  assert.match(source, /installationGeneration \+= 1;[\s\S]*?installed = false;/);
  assert.doesNotMatch(source, /\.then\(\(handle\) => disposers\.push/);
});

test("native haptics are centralized behind a local-action adapter", async () => {
  const [bridge, connection, haptics] = await Promise.all([
    readFile(new URL("../src/nativeBridge.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/ConnectionScreen.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/haptics.ts", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(bridge, /@capacitor\/haptics/);
  assert.doesNotMatch(connection, /@capacitor\/haptics/);
  assert.match(bridge, /nativeTapFeedback\(\)/);
  assert.match(connection, /nativeTapFeedback\(\)/);
  assert.match(haptics, /Haptics\.selectionChanged/);
  assert.match(haptics, /Haptics\.impact/);
  assert.match(haptics, /Haptics\.notification/);
  assert.match(bridge, /NATIVE_HAPTIC_EVENT/);
});

test("Android back keeps one enabled dispatcher and opts into predictive back", async () => {
  const [config, manifest] = await Promise.all([
    readFile(new URL("../capacitor.config.ts", import.meta.url), "utf8"),
    readFile(new URL("../android/app/src/main/AndroidManifest.xml", import.meta.url), "utf8"),
  ]);

  assert.match(config, /disableBackButtonHandler:\s*false/);
  assert.match(manifest, /android:enableOnBackInvokedCallback="true"/);
});

test("staged picker files are read through the bridge, not a cross-origin file fetch", async () => {
  const source = await readFile(new URL("../src/nativeBridge.ts", import.meta.url), "utf8");
  const reader = source.slice(source.indexOf("export async function readNativeStagedFile"));
  const body = reader.slice(0, reader.indexOf("\n}\n")).replace(/^\s*\/\/.*$/gm, "");

  assert.match(body, /Filesystem\.readFile\(\{ path: metadata\.stagingPath, directory: Directory\.Data \}\)/);
  assert.doesNotMatch(body, /convertFileSrc|fetch\(/,
    "the Link loopback page cannot fetch capacitor://localhost/_capacitor_file_ (no CORS headers): iOS says Load failed");
});

test("WebView fetch stays in the WebView cookie jar", async () => {
  const config = await readFile(new URL("../capacitor.config.ts", import.meta.url), "utf8");
  assert.match(config, /CapacitorHttp:\s*\{[\s\S]*?enabled:\s*false/,
    "a patched fetch claims the Link proxy cookie into native storage, so the loopback shell gets 401");
});

test("native shell leaves safe-area painting to the web app", async () => {
  const [config, index, scene] = await Promise.all([
    readFile(new URL("../capacitor.config.ts", import.meta.url), "utf8"),
    readFile(new URL("../../web/src/index.html", import.meta.url), "utf8"),
    readFile(new URL("../ios/App/App/SceneDelegate.swift", import.meta.url), "utf8"),
  ]);

  assert.match(config, /ios:\s*\{[\s\S]*?contentInset:\s*"never"/,
    "WKWebView must not insert a native top gutter above the selected workspace background");
  assert.match(config, /SystemBars:\s*\{[\s\S]*?insetsHandling:\s*"disable"/,
    "Capacitor SystemBars must not double-consume insets owned by the SafeArea plugin");
  assert.match(scene, /contentInsetAdjustmentBehavior\s*=\s*\.never/);
  assert.match(scene, /contentInset\s*=\s*\.zero/);
  // iOS 26+ scroll edge effects would lay a system band over the page under
  // the status bar and home indicator.
  for (const edge of ["top", "bottom", "left", "right"]) {
    assert.match(scene, new RegExp(`scroll\\.${edge}EdgeEffect\\.isHidden = true`), `${edge} edge effect stays hidden`);
  }
  // A newly loaded document can start with a zero safe area until WebKit's
  // next visible-rect update; the controller forces one after every load.
  assert.match(scene, /webView\?\.observe\(\\\.isLoading[\s\S]*?refreshPageSafeArea\(\)/);
  // Moving the root WebView's frame changes its safe area, so the nudge must
  // not run from the safe-area hook (1.2.329 recursed and crashed at launch).
  assert.doesNotMatch(scene, /override func viewSafeAreaInsetsDidChange/);
  assert.match(scene, /guard !refreshingPageSafeArea/);
  assert.match(scene, /webView\.frame = frame\.insetBy\(dx: 0, dy: 0\.5\)\s*\n\s*webView\.frame = frame/);
  assert.match(index, /viewport-fit=cover/,
    "the web viewport must remain edge-to-edge so CSS safe-area tokens can position controls");
});

test("the iOS WebView's own background follows the page canvas, not the launch colour", async () => {
  const [config, scene] = await Promise.all([
    readFile(new URL("../capacitor.config.ts", import.meta.url), "utf8"),
    readFile(new URL("../ios/App/App/SceneDelegate.swift", import.meta.url), "utf8"),
  ]);
  // The plugin grows the WebView before the page has painted the strip the
  // closing keyboard uncovers; the WebView's background shows there meanwhile.
  assert.match(config, /Keyboard:\s*\{[\s\S]*?resize:\s*KeyboardResize\.Native/);
  assert.match(config, /backgroundColor:\s*"#07091c"/, "the brand night stays the launch colour");
  assert.match(scene, /webView\?\.observe\(\\\.underPageBackgroundColor, options: \[\.new\]\)/,
    "no .initial: before the first page paints, the launch colour stays");
  assert.match(scene, /observed\.backgroundColor = canvas/);
  assert.match(scene, /observed\.scrollView\.backgroundColor = canvas/,
    "the scroll view's background is what WKWebView shows beyond the painted page");
});

test("the app names its shell in sign-in user agents", async () => {
  const [config, web] = await Promise.all([
    readFile(new URL("../capacitor.config.ts", import.meta.url), "utf8"),
    readFile(new URL("../../web/src/clientUserAgent.ts", import.meta.url), "utf8"),
  ]);
  // Capacitor appends this to the WebView's own agent on iOS and Android. It is
  // the only way the account's device list can tell the app from Safari or
  // Chrome on the same phone, which ship the same WebKit agent.
  assert.match(config, /^\s{2}appendUserAgent:\s*"PolythMobile",$/m);
  assert.match(web, /PolythMobile/, "the web bundle parses the token the app appends");
});

test("iOS embedded frames cannot reach the native bridge, app cookies or silent media capture", async () => {
  const [scene, app] = await Promise.all([
    readFile(new URL("../ios/App/App/SceneDelegate.swift", import.meta.url), "utf8"),
    readFile(new URL("../ios/App/App/AppDelegate.swift", import.meta.url), "utf8"),
  ]);
  const start = scene.indexOf("final class PolythFrameGate");
  assert.ok(start >= 0, "the gate exists");
  const gate = scene.slice(start, scene.indexOf("\n}\n", start));

  assert.match(gate, /guard message\.frameInfo\.isMainFrame else \{ return \}\s+capacitor\.userContentController\(/);
  assert.match(gate, /decisionHandler\(frame\.isMainFrame \? \.grant : \.prompt\)/);
  assert.match(gate, /guard frame\.isMainFrame else \{\s+completionHandler\(nil\)\s+return\s+\}\s+capacitor\.webView\(/);
  // Capacitor's own handler has to go, or it still answers every frame.
  assert.match(gate, /removeScriptMessageHandler\(forName: handlerName\)\s+capacitor\.contentController\.add\(gate, name: handlerName\)/);

  // Every Capacitor view controller installs it, before anything else.
  const native = scene + app;
  const controllers = native.match(/: CAPBridgeViewController \{/g) ?? [];
  const installs = native.match(/super\.capacitorDidLoad\(\)\s+PolythFrameGate\.install\(on: webView\)/g) ?? [];
  assert.equal(controllers.length, 2);
  assert.equal(installs.length, controllers.length);
});
