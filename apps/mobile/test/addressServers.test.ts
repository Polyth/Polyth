import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");

/** The body of one native method, up to the next member of its class. */
function method(source: string, signature: RegExp): string {
  const start = source.search(signature);
  assert.ok(start >= 0, `${signature} exists`);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n\s*(?:@objc func|override func|@PluginMethod|@Override|private func|private void|private List|static func)/);
  return source.slice(start, next < 0 ? undefined : start + 1 + next);
}

test("the WebView config still allows only the Link loopback proxy", async () => {
  const config = await read("../capacitor.config.ts");
  assert.match(config, /allowNavigation: \["127\.0\.0\.1"\]/);
});

test("a server joined by address opens in the app only after the bundled screen allowed it", async () => {
  const [swift, android] = await Promise.all([
    read("../ios/App/App/SceneDelegate.swift"),
    read("../android/app/src/main/java/com/polyth/mobile/PolythNavigationPlugin.java"),
  ]);

  assert.match(swift, /CAPPluginMethod\(name: "allowServer"/);
  assert.match(swift, /CAPPluginMethod\(name: "forgetServer"/);

  // Only the bundled connection screen may change the list.
  for (const name of ["allowServer", "forgetServer"]) {
    assert.match(method(swift, new RegExp(`@objc func ${name}\\(`)), /guard trusted\(call\) else \{ return \}/);
    assert.match(method(android, new RegExp(`public void ${name}\\(`)), /if \(!trusted\(call\)\) return;/);
  }

  // The navigation hook only ever widens to a listed origin; anything else
  // falls back to Capacitor's policy (null), never to a blanket allow.
  const iosHook = method(swift, /override func shouldOverrideLoad\(/);
  assert.match(iosHook, /PolythAddressServers\.contains\(origin\) else \{ return nil \}/);
  assert.match(iosHook, /return false/);
  assert.doesNotMatch(iosHook, /return true/);
  const androidHook = method(android, /public Boolean shouldOverrideLoad\(/);
  assert.match(androidHook, /!servers\(\)\.contains\(origin\)\) return null;/);
  assert.doesNotMatch(androidHook, /return true/);

  // Origins are http(s) without credentials, as JavaScript's URL.origin writes them.
  assert.match(swift, /scheme == "https" \|\| scheme == "http"/);
  assert.match(swift, /url\.user == nil, url\.password == nil/);
  assert.match(android, /url\.getUserInfo\(\) != null\) return null;/);
});

test("the connect screen allows the server natively before it navigates there", async () => {
  const screen = await read("../src/ConnectionScreen.tsx");
  const connect = screen.slice(screen.indexOf("const connectToAddress"), screen.indexOf("const forgetAddress"));
  const allow = connect.indexOf("await allowNativeServer(origin)");
  const navigate = connect.indexOf("navigateToMobileHost(host");
  assert.ok(allow > 0 && navigate > allow, "allowNativeServer runs before navigateToMobileHost");
  assert.doesNotMatch(screen, /Connect insecurely|Insecure server address/);
});
