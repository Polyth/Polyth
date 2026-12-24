import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const projectPath = fileURLToPath(new URL("../ios/App/App.xcodeproj/project.pbxproj", import.meta.url));

// `netdev` (through iroh's iOS interface listing) calls the res_9_* resolver
// API, which lives in libresolv. A static Rust library cannot link it itself, so
// the App target must. Without this the archive fails with
// "Undefined symbols: _res_9_getservers" and the iOS job produces no build.
test("iOS App target links libresolv for the Polyth Link static library", async () => {
  const project = await readFile(projectPath, "utf8");
  const phaseStart = project.indexOf("isa = PBXFrameworksBuildPhase;");
  assert.notEqual(phaseStart, -1, "the App target has no Frameworks build phase");
  const files = project.slice(phaseStart, project.indexOf(");", phaseStart));
  assert.ok(files.includes("libresolv.tbd in Frameworks"), "the App target must link libresolv.tbd");

  const reference = project
    .split("\n")
    .find((line) => line.includes("/* libresolv.tbd */") && line.includes("PBXFileReference"));
  assert.ok(reference, "libresolv.tbd needs a file reference");
  assert.ok(reference.includes("path = usr/lib/libresolv.tbd;"), "libresolv.tbd must point at the SDK library");
  assert.ok(reference.includes("sourceTree = SDKROOT;"), "libresolv.tbd must resolve from the SDK");
});

// The link's handshake runs beside the WebView and the connection screen
// loading, not after them. The scene that connects is what says the app is
// coming onto the screen: while the app delegate finishes launching, UIKit
// still reports a scene-based app as `.background`, so a start that asked for
// anything else there never ran (no launch of six recorded on a phone had it).
// `prestart` in the native client is what lets the screen's own `connect` wait
// for that attempt; a plain `connect` here would be cancelled and dialed again
// by the screen's.
test("iOS starts the last server's link when its scene connects, before the WebView", async () => {
  const read = (name: string) => readFile(fileURLToPath(new URL(`../ios/App/App/${name}`, import.meta.url)), "utf8");
  const [delegate, scenes, info] = await Promise.all([read("AppDelegate.swift"), read("SceneDelegate.swift"), read("Info.plist")]);
  assert.match(info, /<key>UIApplicationSceneManifest<\/key>/);
  const connecting = scenes.slice(scenes.indexOf("willConnectTo session"));
  const start = connecting.indexOf("PolythLinkRuntime.shared.prestart()");
  assert.ok(start > 0 && start < connecting.indexOf("UIWindow(windowScene:"), "started before the window is built");
  const launching = delegate.slice(delegate.indexOf("didFinishLaunchingWithOptions"));
  assert.doesNotMatch(launching.slice(0, launching.indexOf("return true")), /applicationState|prestart\(\)/);
  const prestart = delegate.slice(delegate.indexOf("func prestart()"), delegate.indexOf("var currentConnectionID"));
  assert.match(prestart, /invoke\("prestart", \["connectionId": connectionID\], secret: secret\)/);
  assert.doesNotMatch(prestart, /invoke\("connect"/);
  // Never on the plugin's serial queue: a handshake that hangs would hold the
  // connection list behind it.
  assert.match(prestart, /prestartQueue\.async/);
});

// The bundled page asks for the launch session before it renders anything. It
// must get one that already exists and never start a connect of its own: that
// stays the connection screen's, with its errors and its cancel.
test("iOS hands the launch session to the bundled page only", async () => {
  const delegate = await readFile(fileURLToPath(new URL("../ios/App/App/AppDelegate.swift", import.meta.url)), "utf8");
  assert.match(delegate, /CAPPluginMethod\(name: "openPrestarted", returnType: CAPPluginReturnPromise\)/);
  const method = delegate.slice(delegate.indexOf("@objc func openPrestarted(_ call: CAPPluginCall)"), delegate.indexOf("@objc func recoverConnection(_ call: CAPPluginCall)"));
  assert.match(method, /guard trusted\(call\)/);
  assert.match(method, /self\.invoke\("launch", \["connectionId": connectionID\]\)/);
  assert.match(method, /rememberTransport\(connectionID, launch: result\)/);
  assert.doesNotMatch(method, /keychain|"connect"/);
});
