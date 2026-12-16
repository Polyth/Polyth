import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { readPngInfo } from "../../../scripts/pngRead.ts";

// The alternative app icons (Settings > Appearance > App icon) are wired in
// three places that cannot be built here: the Android manifest aliases and
// plugin, the iOS alternate icon sets and plugin, and the web plugin wrapper.
// These checks keep their names and files in step.

const appRoot = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(appRoot, path), "utf8");
const res = "android/app/src/main/res";

test("the web wrapper and both native plugins agree on name and methods", () => {
  const web = read("src/nativeAppIcon.ts");
  const kotlinless = read("android/app/src/main/java/com/polyth/mobile/PolythAppIconPlugin.java");
  const swift = read("ios/App/App/PolythAppIconPlugin.swift");
  assert.match(web, /registerPlugin<NativeAppIconPlugin>\("PolythAppIcon"\)/);
  assert.match(kotlinless, /@CapacitorPlugin\(name = "PolythAppIcon"\)/);
  assert.match(swift, /jsName = "PolythAppIcon"/);
  for (const method of ["getIcon", "setIcon"]) {
    assert.match(kotlinless, new RegExp(`public void ${method}\\(`));
    assert.match(swift, new RegExp(`CAPPluginMethod\\(name: "${method}"`));
  }
  for (const name of ["original", "flat", "mono"]) {
    assert.ok(web.includes(`"${name}"`) && kotlinless.includes(`"${name}"`) && swift.includes(`"${name}"`), name);
  }
  assert.match(read("android/app/src/main/java/com/polyth/mobile/MainActivity.java"), /registerPlugin\(PolythAppIconPlugin\.class\)/);
  assert.match(read("ios/App/App/SceneDelegate.swift"), /registerPluginInstance\(PolythAppIconPlugin\(\)\)/);
});

test("Android lists exactly one launcher entry at a time, as aliases", () => {
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  const plugin = read("android/app/src/main/java/com/polyth/mobile/PolythAppIconPlugin.java");
  const aliases = [...manifest.matchAll(/<activity-alias[\s\S]*?<\/activity-alias>/g)].map((match) => match[0]);
  assert.deepEqual(
    aliases.map((alias) => /android:name="\.(\w+)"/.exec(alias)![1]),
    ["IconOriginal", "IconFlat", "IconMono"],
  );
  assert.deepEqual(
    aliases.map((alias) => /android:enabled="(\w+)"/.exec(alias)![1]),
    ["true", "false", "false"],
    "only the original entry is enabled out of the box",
  );
  for (const alias of aliases) {
    assert.match(alias, /android\.intent\.category\.LAUNCHER/);
    assert.match(alias, /android:targetActivity="\.MainActivity"/);
    const name = /android:name="\.(\w+)"/.exec(alias)![1];
    assert.ok(plugin.includes(`"com.polyth.mobile.${name}"`), `${name} is switched by the plugin`);
  }
  // MainActivity is reached through the aliases only; a second LAUNCHER entry
  // would show two icons.
  const activity = /<activity\s[\s\S]*?<\/activity>/.exec(manifest)![0];
  assert.doesNotMatch(activity, /category\.LAUNCHER/);
  assert.match(activity, /android:scheme="polyth"/, "the polyth:// deep link stays on MainActivity");
});

test("every Android icon the aliases name exists at every density", () => {
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  const names = new Set([...manifest.matchAll(/android:(?:icon|roundIcon)="@mipmap\/(\w+)"/g)].map((match) => match[1]!));
  assert.ok(names.has("ic_launcher_flat") && names.has("ic_launcher_mono_round"));
  for (const name of names) {
    assert.ok(existsSync(join(appRoot, res, "mipmap-anydpi-v26", `${name}.xml`)) || name === "ic_launcher" || name === "ic_launcher_round", `${name} adaptive icon`);
    for (const density of ["ldpi", "mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]) {
      assert.ok(existsSync(join(appRoot, res, `mipmap-${density}`, `${name}.png`)), `${name} at ${density}`);
    }
  }
  for (const layer of ["ic_launcher_flat_foreground", "ic_launcher_mono_foreground"]) {
    for (const density of ["ldpi", "mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]) {
      assert.ok(existsSync(join(appRoot, res, `mipmap-${density}`, `${layer}.png`)), `${layer} at ${density}`);
    }
  }
  const mono = read(`${res}/mipmap-anydpi-v26/ic_launcher_mono.xml`);
  assert.match(mono, /<monochrome /, "Android 13+ themed icons need a monochrome layer");
});

test("iOS ships both alternate icon sets as opaque 1024px PNGs and names them in the build", () => {
  const project = read("ios/App/App.xcodeproj/project.pbxproj");
  const settings = project.match(/ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES = "AppIconFlat AppIconMono";/g) ?? [];
  assert.equal(settings.length, 2, "Debug and Release both name the alternates");
  assert.equal((project.match(/PolythAppIconPlugin\.swift/g) ?? []).length, 6, "file reference, group, build file and sources phase");
  for (const [set, files] of [
    ["AppIconFlat", ["AppIconFlat.png"]],
    ["AppIconMono", ["AppIconMono.png", "AppIconMono-dark.png"]],
  ] as const) {
    const directory = `ios/App/App/Assets.xcassets/${set}.appiconset`;
    const contents = JSON.parse(read(`${directory}/Contents.json`)) as { images: Array<{ filename: string }> };
    assert.deepEqual(contents.images.map((image) => image.filename), files);
    for (const file of files) {
      const info = readPngInfo(join(appRoot, directory, file));
      assert.equal(info.width, 1024);
      assert.equal(info.height, 1024);
      assert.equal(info.colorType, 2, `${file} has no alpha channel (the App Store rejects an icon with one)`);
    }
  }
});
