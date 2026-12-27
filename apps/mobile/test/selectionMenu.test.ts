import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");
const NAME = "polythSelectionMenu";

test("the page and both apps mean the same switch", async () => {
  const [page, scene, menu, activity] = await Promise.all([
    read("../../web/src/systemSelectionMenu.ts"),
    read("../ios/App/App/SceneDelegate.swift"),
    read("../android/app/src/main/java/com/polyth/mobile/PolythSelectionMenu.java"),
    read("../android/app/src/main/java/com/polyth/mobile/MainActivity.java"),
  ]);
  assert.match(page, new RegExp(`messageHandlers\\?\\.${NAME}`));
  assert.match(page, new RegExp(`host\\.${NAME}`));
  assert.match(page, /android\.own\(own\)/);
  assert.match(scene, new RegExp(`static let name = "${NAME}"`));
  assert.match(menu, new RegExp(`NAME = "${NAME}"`));
  assert.match(menu, /@JavascriptInterface\s+public void own\(boolean owns\)/);
  assert.match(activity, /addJavascriptInterface\(selectionMenu, PolythSelectionMenu\.NAME\)/);
});

test("iOS: the menu is left out only while the page says so, and a new document starts without it", async () => {
  const scene = await read("../ios/App/App/SceneDelegate.swift");
  const view = scene.slice(scene.indexOf("final class PolythWebView: WKWebView"), scene.indexOf("final class PolythSelectionMenuMessage"));
  assert.match(view, /var pageOwnsSelectionMenu = false/);
  assert.match(view, /if pageOwnsSelectionMenu, !\(sender is UIKeyCommand\) \{ return false \}\s*return super\.canPerformAction/);
  assert.match(view, /guard pageOwnsSelectionMenu, builder\.system != \.main else \{ return \}/);
  // The app's own controller hands Capacitor this view, with the page's handler on it.
  const controller = scene.slice(scene.indexOf("final class PolythRootBridgeViewController"));
  assert.match(controller, /override func webView\(with frame: CGRect, configuration: WKWebViewConfiguration\) -> WKWebView \{[\s\S]*?return PolythWebView\(frame: frame, configuration: configuration\)/);
  // Only the page itself is heard, not a frame in it, and only a literal true.
  assert.match(scene, /guard message\.frameInfo\.isMainFrame/);
  assert.match(scene, /pageOwnsSelectionMenu = message\.body as\? Bool == true/);
  assert.match(scene, /didCommit navigation: WKNavigation!\) \{[\s\S]{0,200}pageOwnsSelectionMenu = false/);
});

test("Android: only the floating menu has a stand-in, and the WebView hears of its end", async () => {
  const [menu, activity] = await Promise.all([
    read("../android/app/src/main/java/com/polyth/mobile/PolythSelectionMenu.java"),
    read("../android/app/src/main/java/com/polyth/mobile/MainActivity.java"),
  ]);
  assert.equal(menu.match(/@JavascriptInterface/g)?.length, 1, "the page can reach nothing but the switch");
  assert.match(menu, /private volatile boolean pageOwns;/);
  assert.match(menu, /pageOwns && type == ActionMode\.TYPE_FLOATING \? new Unseen/);
  assert.match(menu, /public void finish\(\) \{\s*if \(finished\) return;\s*finished = true;\s*callback\.onDestroyActionMode\(this\);/);
  assert.match(activity, /return unseen != null \? unseen : super\.onWindowStartingActionMode\(callback, type\);/);
  assert.match(activity, /onPageStarted\(WebView webView\) \{\s*selectionMenu\.reset\(\);/);
});
