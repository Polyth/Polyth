import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const script = (name: string) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
const watch = script("configure-ios-watch.mjs");
const liveActivity = script("configure-ios-live-activity.mjs");
const notificationService = script("configure-ios-notification-service.mjs");
const realProject = fileURLToPath(new URL("../ios/App/App.xcodeproj/project.pbxproj", import.meta.url));
const iosApp = fileURLToPath(new URL("../ios/App/", import.meta.url));

const APP_TARGET = "504EC3031FED79650016851F";
const APP_SOURCES = "504EC3001FED79650016851F";
const PREFIX = "A2D15C0D2F5D";

async function withProject<T>(body: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "polyth-pbx-watch-"));
  try {
    const path = join(dir, "project.pbxproj");
    await copyFile(realProject, path);
    return await body(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function configure(file: string, path: string, env: Record<string, string> = {}, ...extra: string[]) {
  return run(process.execPath, [file, path, ...extra], {
    env: { ...process.env, POLYTH_IOS_NOTIFICATION_SERVICE: "", POLYTH_IOS_LIVE_ACTIVITY: "", POLYTH_IOS_WATCH: "", ...env },
  });
}

/** Splits the objects section into id -> body (top-level entries only). */
function objects(text: string): Map<string, string> {
  const start = text.indexOf("objects = {\n") + "objects = {\n".length;
  const end = text.indexOf("\n\t};\n\trootObject");
  const found = new Map<string, string>();
  let current: string | null = null;
  let body: string[] = [];
  for (const line of text.slice(start, end).split("\n")) {
    const open = /^\t\t([0-9A-F]{24}) .*= \{(.*)$/.exec(line);
    if (current === null && open) {
      if (/\};\s*$/.test(line)) {
        assert.ok(!found.has(open[1]), `duplicate object ${open[1]}`);
        found.set(open[1], line);
      } else {
        current = open[1];
        body = [line];
      }
    } else if (current !== null) {
      body.push(line);
      if (line === "\t\t};") {
        assert.ok(!found.has(current), `duplicate object ${current}`);
        found.set(current, body.join("\n"));
        current = null;
      }
    }
  }
  assert.equal(current, null, "unterminated object");
  return found;
}

function assertClosedGraph(text: string): Map<string, string> {
  const all = objects(text);
  const root = /rootObject = ([0-9A-F]{24})/.exec(text)![1];
  for (const ref of new Set(text.match(/\b[0-9A-F]{24}\b/g))) {
    assert.ok(ref === root || all.has(ref), `dangling reference ${ref}`);
  }
  return all;
}

const idsIn = (block: string) => [...block.matchAll(/^\t{4}([0-9A-F]{24}) /gm)].map((match) => match[1]);
const targetOf = (all: Map<string, string>, product: string) =>
  [...all.values()].find((body) => body.includes("isa = PBXNativeTarget;") && body.includes(`/* ${product} */;\n\t\t\tproductType`) ) ?? [...all.values()].find((body) => body.includes("isa = PBXNativeTarget;") && body.includes(`name = ${product};`));

async function filesIn(dir: string, extension: string) {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  return names.filter((name) => name.endsWith(extension)).sort();
}

const bothFolders = async (root: string, extension: string) => [
  ...await filesIn(join(root, "PolythWatch"), extension),
  ...await filesIn(join(root, "PolythWatchShared"), extension),
];

/** The file names a target's build phase compiles or copies, in order. */
function phaseFiles(all: Map<string, string>, target: string, phase: "Sources" | "Resources") {
  const phaseId = new RegExp(`([0-9A-F]{24}) /\\* ${phase} \\*/`).exec(target)![1];
  return idsIn(all.get(phaseId)!).map((key) => /path = ([^;]+);/.exec(all.get(/fileRef = ([0-9A-F]{24})/.exec(all.get(key)!)![1])!)![1]);
}

test("the watch patch is idempotent and opt-out leaves the project byte-identical", async () => {
  await withProject(async (path) => {
    await configure(watch, path);
    const once = await readFile(path, "utf8");
    assert.notEqual(once, await readFile(realProject, "utf8"));
    await configure(watch, path);
    assert.equal(await readFile(path, "utf8"), once);
  });
  await withProject(async (path) => {
    await configure(watch, path, { POLYTH_IOS_WATCH: "0" });
    assert.equal(await readFile(path, "utf8"), await readFile(realProject, "utf8"));
  });
});

test("the watch target, configurations, embed phase and dependency are wired", async () => {
  await withProject(async (path) => {
    await configure(watch, path);
    const text = await readFile(path, "utf8");
    const all = assertClosedGraph(text);
    const added = [...all.keys()].filter((key) => key.startsWith(PREFIX));
    for (const key of added) assert.ok(text.split(key).length - 1 >= 2, `${key} is defined but never referenced`);

    const target = targetOf(all, "PolythWatch")!;
    assert.ok(target, "no PolythWatch target");
    const targetId = /^\t\t([0-9A-F]{24})/.exec(target)![1];
    assert.match(target, /productType = "com\.apple\.product-type\.application";/);
    assert.match(target, /productReference = [0-9A-F]{24} \/\* PolythWatch\.app \*\/;/);

    const configList = /buildConfigurationList = ([0-9A-F]{24})/.exec(target)![1];
    const configs = idsIn(all.get(configList)!).map((key) => all.get(key)!);
    assert.equal(configs.length, 2);
    assert.deepEqual(configs.map((config) => /name = (\w+);/.exec(config)![1]).sort(), ["Debug", "Release"]);
    for (const config of configs) {
      assert.match(config, /PRODUCT_BUNDLE_IDENTIFIER = com\.polyth\.mobile\.watchkitapp;/);
      assert.match(config, /INFOPLIST_KEY_WKCompanionAppBundleIdentifier = com\.polyth\.mobile;/);
      assert.match(config, /INFOPLIST_KEY_WKApplication = YES;/);
      assert.match(config, /SDKROOT = watchos;/);
      assert.match(config, /WATCHOS_DEPLOYMENT_TARGET = 10\.0;/);
      assert.match(config, /TARGETED_DEVICE_FAMILY = 4;/);
      assert.match(config, /GENERATE_INFOPLIST_FILE = YES;/);
      assert.match(config, /INFOPLIST_KEY_NSMicrophoneUsageDescription = "[^"]+";/);
      assert.match(config, /ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;/);
      assert.match(config, /ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME = AccentColor;/);
      assert.match(config, /CODE_SIGN_ENTITLEMENTS = PolythWatch\/PolythWatch\.entitlements;/);
      assert.match(config, /\bINFOPLIST_FILE = PolythWatch\/Info\.plist;/);
      assert.match(config, /INFOPLIST_KEY_WKRunsIndependentlyOfCompanionApp = YES;/);
    }

    const app = all.get(APP_TARGET)!;
    const phaseIds = [...(/buildPhases = \(\n((?:\t+[0-9A-F]{24}.*\n)*)/.exec(app)![1]).matchAll(/([0-9A-F]{24})/g)].map((match) => match[1]);
    const embed = phaseIds.map((phase) => all.get(phase)!).find((body) => body.includes("PolythWatch.app in "))!;
    assert.ok(embed, "PolythWatch.app is not in an App build phase");
    assert.match(embed, /isa = PBXCopyFilesBuildPhase;/);
    assert.match(embed, /dstPath = "\$\(CONTENTS_FOLDER_PATH\)\/Watch";/);
    assert.match(embed, /dstSubfolderSpec = 16;/);
    assert.match(embed, /name = "Embed Watch Content";/);
    const buildFileId = /([0-9A-F]{24}) \/\* PolythWatch\.app in /.exec(embed)![1];
    assert.match(all.get(buildFileId)!, /settings = \{ATTRIBUTES = \(RemoveHeadersOnCopy, \); \};/);
    const dependencies = /dependencies = \(\n((?:\t+[0-9A-F]{24}.*\n)*)/.exec(app)![1];
    assert.ok([...dependencies.matchAll(/([0-9A-F]{24})/g)].some((match) => all.get(match[1])!.includes(`target = ${targetId}`)), "App does not depend on PolythWatch");

    // Frameworks are empty; resources hold the catalogs and the privacy manifest.
    const phases = /buildPhases = \(\n((?:\t+[0-9A-F]{24}.*\n)*)/.exec(target)![1];
    const [sourcesId, frameworksId, resourcesId] = [...phases.matchAll(/([0-9A-F]{24})/g)].map((match) => match[1]);
    assert.equal(idsIn(all.get(frameworksId)!).length, 0);
    assert.deepEqual(phaseFiles(all, target, "Resources"), ["Assets.xcassets", ...await bothFolders(iosApp, ".xcstrings"), "PrivacyInfo.xcprivacy"]);
    assert.ok(resourcesId);
    assert.doesNotMatch(text, /(Info\.plist|\.entitlements) in (Sources|Resources)/);
    assert.ok(sourcesId);
  });
});

test("one source build file per Swift file, and the bridge compiles only in the App", async () => {
  await withProject(async (path) => {
    await configure(watch, path);
    const text = await readFile(path, "utf8");
    const all = assertClosedGraph(text);
    const expected = await bothFolders(iosApp, ".swift");
    assert.ok(expected.includes("PolythWatchApp.swift"));
    const target = targetOf(all, "PolythWatch")!;
    const sourcesId = /buildPhases = \(\n\t+([0-9A-F]{24}) \/\* Sources \*\//.exec(target)![1];
    assert.deepEqual(phaseFiles(all, target, "Sources"), expected);

    const appSources = idsIn(all.get(APP_SOURCES)!).map((key) => all.get(key)!);
    assert.ok(appSources.some((body) => body.includes("PolythWatchBridge.swift in Sources")), "bridge missing from App sources");
    assert.equal((text.match(/PolythWatchBridge\.swift in Sources \*\/ = /g) ?? []).length, 1);
    assert.ok(!all.get(sourcesId)!.includes("PolythWatchBridge"), "the bridge belongs to the App target only");
    const appGroup = all.get("504EC3061FED79650016851F")!;
    assert.match(appGroup, /PolythWatchBridge\.swift \*\//);
    // Without the patch the bridge is never compiled.
    assert.ok(!(await readFile(realProject, "utf8")).includes("PolythWatchBridge"));
  });
});

test("source enumeration comes from the given directory and refuses an unusable one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "polyth-watch-src-"));
  try {
    await mkdir(join(dir, "PolythWatch"));
    await mkdir(join(dir, "App"));
    await writeFile(join(dir, "App", "PolythWatchBridge.swift"), "// bridge\n");
    await withProject(async (path) => {
      await assert.rejects(configure(watch, path, {}, dir), /no Swift file/);
      await writeFile(join(dir, "PolythWatch", "Other.swift"), "// x\n");
      await assert.rejects(configure(watch, path, {}, dir), /PolythWatchApp\.swift/);
      await writeFile(join(dir, "PolythWatch", "PolythWatchApp.swift"), "// app\n");
      await configure(watch, path, {}, dir);
      const all = assertClosedGraph(await readFile(path, "utf8"));
      const names = [...all.values()].filter((body) => body.includes("isa = PBXFileReference") && body.includes("sourcecode.swift")).map((body) => /path = ([^;]+);/.exec(body)![1]);
      assert.ok(names.includes("Other.swift") && names.includes("PolythWatchApp.swift"));
      assert.ok(!names.includes("WatchStore.swift"));
    });
    await withProject(async (path) => {
      await rm(join(dir, "App", "PolythWatchBridge.swift"));
      await assert.rejects(configure(watch, path, {}, dir), /PolythWatchBridge\.swift is missing/);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the shared folder and its resources join the watch target, and a name in both folders is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "polyth-watch-shared-"));
  try {
    for (const folder of ["PolythWatch", "App"]) await mkdir(join(dir, folder));
    await writeFile(join(dir, "App", "PolythWatchBridge.swift"), "// bridge\n");
    await writeFile(join(dir, "PolythWatch", "PolythWatchApp.swift"), "// app\n");

    // No shared folder and no catalog: nothing extra.
    await withProject(async (path) => {
      await configure(watch, path, {}, dir);
      const text = await readFile(path, "utf8");
      const target = targetOf(assertClosedGraph(text), "PolythWatch")!;
      assert.deepEqual(phaseFiles(objects(text), target, "Resources"), ["Assets.xcassets"]);
      assert.doesNotMatch(text, /PolythWatchShared|xcstrings/);
    });

    await mkdir(join(dir, "PolythWatchShared"));
    await writeFile(join(dir, "PolythWatch", "Localizable.xcstrings"), "{}\n");
    await writeFile(join(dir, "PolythWatchShared", "Model.swift"), "// shared\n");
    await writeFile(join(dir, "PolythWatchShared", "Shared.xcstrings"), "{}\n");
    await writeFile(join(dir, "PolythWatchShared", "PrivacyInfo.xcprivacy"), "<plist/>\n");
    await withProject(async (path) => {
      await configure(watch, path, {}, dir);
      const text = await readFile(path, "utf8");
      const all = assertClosedGraph(text);
      const target = targetOf(all, "PolythWatch")!;
      assert.deepEqual(phaseFiles(all, target, "Sources"), ["PolythWatchApp.swift", "Model.swift"]);
      assert.deepEqual(phaseFiles(all, target, "Resources"), ["Assets.xcassets", "Localizable.xcstrings", "Shared.xcstrings", "PrivacyInfo.xcprivacy"]);
      assert.equal((text.match(/lastKnownFileType = text\.json\.xcstrings;/g) ?? []).length, 2);
      assert.match(text, /lastKnownFileType = text\.xml; path = PrivacyInfo\.xcprivacy;/);
      const group = [...all.values()].find((body) => body.includes("isa = PBXGroup;") && body.includes("path = PolythWatchShared;"))!;
      assert.ok(group, "no PolythWatchShared group");
      const groupId = /^\t\t([0-9A-F]{24})/.exec(group)![1];
      assert.deepEqual(idsIn(group).map((key) => /path = ([^;]+);/.exec(all.get(key)!)![1]), ["Model.swift", "Shared.xcstrings", "PrivacyInfo.xcprivacy"]);
      const main = [...all.values()].find((body) => body.includes("isa = PBXGroup;") && body.includes("/* PolythWatch */,"))!;
      assert.ok(idsIn(main).includes(groupId), "the shared group is not beside PolythWatch");
      await configure(watch, path, {}, dir);
      assert.equal(await readFile(path, "utf8"), text);
    });

    await writeFile(join(dir, "PolythWatchShared", "PolythWatchApp.swift"), "// again\n");
    await withProject(async (path) => {
      await assert.rejects(configure(watch, path, {}, dir), /PolythWatchApp\.swift is in both PolythWatch\/ and PolythWatchShared\//);
      assert.equal(await readFile(path, "utf8"), await readFile(realProject, "utf8"));
    });
    await rm(join(dir, "PolythWatchShared", "PolythWatchApp.swift"));
    await writeFile(join(dir, "PolythWatchShared", "Localizable.xcstrings"), "{}\n");
    await withProject(async (path) => {
      await assert.rejects(configure(watch, path, {}, dir), /Localizable\.xcstrings is in both/);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the watch app's entitlements and Info.plist hold exactly their keys", async () => {
  const keys = (plist: string) => [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]);
  const strings = (plist: string) => [...plist.matchAll(/<string>([^<]+)<\/string>/g)].map((match) => match[1]);
  const entitlements = await readFile(join(iosApp, "PolythWatch/PolythWatch.entitlements"), "utf8");
  assert.deepEqual(keys(entitlements), ["keychain-access-groups"]);
  assert.deepEqual(strings(entitlements), [
    "$(AppIdentifierPrefix)com.polyth.mobile.watchkitapp",
    "$(AppIdentifierPrefix)com.polyth.mobile.watchkitapp.shared",
  ]);
  const info = await readFile(join(iosApp, "PolythWatch/Info.plist"), "utf8");
  assert.deepEqual(keys(info), ["AppIdentifierPrefix", "UIBackgroundModes"]);
  assert.deepEqual(strings(info), ["$(AppIdentifierPrefix)", "audio"]);
});

test("the three patches compose in every order and each stays idempotent", async () => {
  const scripts = [notificationService, liveActivity, watch];
  const orders = [
    [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ].map((order) => order.map((i) => scripts[i]));
  for (const order of orders) {
    await withProject(async (path) => {
      for (const file of order) await configure(file, path);
      const text = await readFile(path, "utf8");
      const all = assertClosedGraph(text);
      for (const product of ["NotificationService", "PolythLiveActivity", "PolythWatch"]) {
        assert.ok([...all.values()].some((body) => body.includes("isa = PBXNativeTarget;") && body.includes(`name = ${product};`)), `${product} target missing`);
      }
      assert.match(text, /targets = \(\n\t+504EC3031FED79650016851F \/\* App \*\/,\n(\t+[0-9A-F]{24} \/\* (NotificationService|PolythLiveActivity|PolythWatch) \*\/,\n){3}\t+\);/);
      for (const file of order) {
        await configure(file, path);
        assert.equal(await readFile(path, "utf8"), text);
      }
    });
  }
});

test("a project of an unknown shape is refused, not guessed", async () => {
  await withProject(async (path) => {
    await writeFile(path, (await readFile(realProject, "utf8")).replace("/* End PBXGroup section */", "/* End PBXGroup section changed */"));
    await assert.rejects(configure(watch, path), /Xcode project shape changed/);
  });
});

test("the privacy manifest gives a reason for every API of the watch code that needs one", async () => {
  const manifest = await readFile(join(iosApp, "PolythWatchShared/PrivacyInfo.xcprivacy"), "utf8");
  const named = [...manifest.matchAll(/NSPrivacyAccessedAPICategory(\w+)/g)].map((match) => match[1]);
  assert.match(manifest, /<string>CA92\.1<\/string>/);
  const needs: Record<string, RegExp> = {
    UserDefaults: /UserDefaults|@AppStorage/,
    FileTimestamp: /creationDate|modificationDate|attributesOfItem|contentModificationDateKey|\bf?stat\(/,
    SystemBootTime: /systemUptime|mach_absolute_time/,
    DiskSpace: /volumeAvailableCapacity|systemFreeSize|systemSize|statfs/,
    ActiveKeyboards: /activeInputModes/,
  };
  const code = (await Promise.all(["PolythWatch", "PolythWatchShared", "PolythWatchWidgets"].map(async (folder) => {
    const names = (await readdir(join(iosApp, folder))).filter((name) => name.endsWith(".swift"));
    return Promise.all(names.map((name) => readFile(join(iosApp, folder, name), "utf8")));
  }))).flat().join("\n");
  assert.deepEqual(named, Object.keys(needs).filter((name) => needs[name].test(code)));
});

test("the asset catalog carries a single watchOS icon and an accent colour", async () => {
  const catalog = join(iosApp, "PolythWatch/Assets.xcassets");
  const icon = JSON.parse(await readFile(join(catalog, "AppIcon.appiconset/Contents.json"), "utf8"));
  assert.deepEqual(icon.images, [{ filename: "icon.png", idiom: "universal", platform: "watchos", size: "1024x1024" }]);
  const png = await readFile(join(catalog, "AppIcon.appiconset/icon.png"));
  assert.equal(png.readUInt32BE(16), 1024);
  assert.equal(png.readUInt32BE(20), 1024);
  assert.equal(png[25], 2, "the icon must be opaque RGB (no alpha)");
  JSON.parse(await readFile(join(catalog, "AccentColor.colorset/Contents.json"), "utf8"));
});
