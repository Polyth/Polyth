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
const widgets = script("configure-ios-watch-widgets.mjs");
const watch = script("configure-ios-watch.mjs");
const liveActivity = script("configure-ios-live-activity.mjs");
const notificationService = script("configure-ios-notification-service.mjs");
const realProject = fileURLToPath(new URL("../ios/App/App.xcodeproj/project.pbxproj", import.meta.url));
const iosApp = fileURLToPath(new URL("../ios/App/", import.meta.url));

const APP_TARGET = "504EC3031FED79650016851F";
const PREFIX = "A2D15C0D2F5E";

async function withProject<T>(body: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "polyth-pbx-widgets-"));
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
    env: {
      ...process.env, POLYTH_IOS_NOTIFICATION_SERVICE: "", POLYTH_IOS_LIVE_ACTIVITY: "",
      POLYTH_IOS_WATCH: "", POLYTH_IOS_WATCH_WIDGETS: "", ...env,
    },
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
const targetNamed = (all: Map<string, string>, name: string) =>
  [...all.values()].find((entry) => entry.includes("isa = PBXNativeTarget;") && entry.includes(`name = ${name};`))!;
const list = (block: string, key: string) =>
  [...new RegExp(`${key} = \\(\n((?:\t+[0-9A-F]{24}.*\n)*)`).exec(block)![1].matchAll(/^\t+([0-9A-F]{24})/gm)].map((match) => match[1]);
const phasesOf = (all: Map<string, string>, target: string) => list(target, "buildPhases").map((key) => all.get(key)!);
const refsIn = (all: Map<string, string>, phase: string) =>
  list(phase, "files").map((key) => /fileRef = ([0-9A-F]{24})/.exec(all.get(key)!)![1]);
const pathsIn = (all: Map<string, string>, phase: string) =>
  refsIn(all, phase).map((key) => /path = ([^;]+);/.exec(all.get(key)!)![1]);
const phase = (all: Map<string, string>, target: string, isa: string) =>
  phasesOf(all, target).find((entry) => entry.includes(`isa = ${isa};`))!;

/** An ios/App with a shared folder and catalogs, independent of the checkout. */
async function withSources<T>(body: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "polyth-widgets-src-"));
  try {
    for (const folder of ["App", "PolythWatch", "PolythWatchShared", "PolythWatchWidgets"]) await mkdir(join(dir, folder));
    await writeFile(join(dir, "App", "PolythWatchBridge.swift"), "// bridge\n");
    await writeFile(join(dir, "PolythWatch", "PolythWatchApp.swift"), "// app\n");
    await writeFile(join(dir, "PolythWatchShared", "Model.swift"), "// shared\n");
    await writeFile(join(dir, "PolythWatchShared", "Store.swift"), "// shared\n");
    await writeFile(join(dir, "PolythWatchShared", "Shared.xcstrings"), "{}\n");
    await writeFile(join(dir, "PolythWatchShared", "PrivacyInfo.xcprivacy"), "<plist/>\n");
    await writeFile(join(dir, "PolythWatchWidgets", "Widgets.swift"), "// widget\n");
    await writeFile(join(dir, "PolythWatchWidgets", "Widgets.xcstrings"), "{}\n");
    await mkdir(join(dir, "PolythWatchWidgets", "Assets.xcassets"));
    return await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the widgets target is wired into the watch app, not the iOS app", async () => {
  await withProject(async (path) => {
    await configure(watch, path);
    const beforeApp = assertClosedGraph(await readFile(path, "utf8")).get(APP_TARGET);
    await configure(widgets, path);
    const text = await readFile(path, "utf8");
    const all = assertClosedGraph(text);
    for (const key of [...all.keys()].filter((entry) => entry.startsWith(PREFIX))) {
      assert.ok(text.split(key).length - 1 >= 2, `${key} is defined but never referenced`);
    }
    assert.equal(all.get(APP_TARGET), beforeApp, "the iOS app target is left alone");

    const target = targetNamed(all, "PolythWatchWidgets");
    const targetId = /^\t\t([0-9A-F]{24})/.exec(target)![1];
    assert.match(target, /productType = "com\.apple\.product-type\.app-extension";/);
    assert.match(target, /productReference = [0-9A-F]{24} \/\* PolythWatchWidgets\.appex \*\/;/);
    assert.ok(list(/targets = \([^)]*\);/.exec(text)![0], "targets").includes(targetId));
    assert.ok(text.includes(`\t\t\t\t\t${targetId} = {\n\t\t\t\t\t\tCreatedOnToolsVersion`), "no TargetAttributes");

    const configs = idsIn(all.get(/buildConfigurationList = ([0-9A-F]{24})/.exec(target)![1])!).map((key) => all.get(key)!);
    assert.deepEqual(configs.map((config) => /name = (\w+);/.exec(config)![1]).sort(), ["Debug", "Release"]);
    for (const config of configs) {
      for (const setting of [
        "PRODUCT_BUNDLE_IDENTIFIER = com.polyth.mobile.watchkitapp.widgets;",
        "SDKROOT = watchos;",
        "WATCHOS_DEPLOYMENT_TARGET = 10.0;",
        "TARGETED_DEVICE_FAMILY = 4;",
        "SWIFT_VERSION = 5.0;",
        "SKIP_INSTALL = YES;",
        "APPLICATION_EXTENSION_API_ONLY = YES;",
        "GENERATE_INFOPLIST_FILE = YES;",
        "INFOPLIST_FILE = PolythWatchWidgets/Info.plist;",
        "CODE_SIGN_ENTITLEMENTS = PolythWatchWidgets/PolythWatchWidgets.entitlements;",
        'LD_RUNPATH_SEARCH_PATHS = "$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks";',
        "MARKETING_VERSION = 1.0;",
        "CURRENT_PROJECT_VERSION = 1;",
        "CODE_SIGN_STYLE = Automatic;",
      ]) assert.ok(config.includes(`\t${setting}\n`), `missing ${setting}`);
    }

    const host = targetNamed(all, "PolythWatch");
    const hostPhases = phasesOf(all, host);
    assert.deepEqual(hostPhases.map((entry) => /isa = (\w+);/.exec(entry)![1]),
      ["PBXSourcesBuildPhase", "PBXFrameworksBuildPhase", "PBXResourcesBuildPhase", "PBXCopyFilesBuildPhase"]);
    const embed = hostPhases[3];
    assert.match(embed, /name = "Embed Foundation Extensions";/);
    assert.match(embed, /dstSubfolderSpec = 13;/);
    assert.match(embed, /dstPath = "";/);
    assert.deepEqual(pathsIn(all, embed), ["PolythWatchWidgets.appex"]);
    assert.match(all.get(list(embed, "files")[0])!, /settings = \{ATTRIBUTES = \(RemoveHeadersOnCopy, \); \};/);
    const dependencies = list(host, "dependencies").map((key) => all.get(key)!);
    assert.equal(dependencies.length, 1);
    assert.ok(dependencies[0].includes(`target = ${targetId}`));
    const proxy = all.get(/targetProxy = ([0-9A-F]{24})/.exec(dependencies[0])![1])!;
    assert.ok(proxy.includes(`remoteGlobalIDString = ${targetId};`));
  });
});

test("shared files compile exactly once in each watch target, through one file reference", async () => {
  await withSources(async (dir) => {
    await withProject(async (path) => {
      await configure(watch, path, {}, dir);
      await configure(widgets, path, {}, dir);
      const text = await readFile(path, "utf8");
      const all = assertClosedGraph(text);
      const host = targetNamed(all, "PolythWatch");
      const target = targetNamed(all, "PolythWatchWidgets");
      assert.deepEqual(pathsIn(all, phase(all, host, "PBXSourcesBuildPhase")), ["PolythWatchApp.swift", "Model.swift", "Store.swift"]);
      assert.deepEqual(pathsIn(all, phase(all, target, "PBXSourcesBuildPhase")), ["Widgets.swift", "Model.swift", "Store.swift"]);
      assert.deepEqual(pathsIn(all, phase(all, target, "PBXResourcesBuildPhase")), ["Assets.xcassets", "Widgets.xcstrings", "Shared.xcstrings", "PrivacyInfo.xcprivacy"]);
      assert.equal(list(phase(all, target, "PBXFrameworksBuildPhase"), "files").length, 0);
      for (const isa of ["PBXSourcesBuildPhase", "PBXResourcesBuildPhase"]) {
        const mine = refsIn(all, phase(all, target, isa)).slice(isa === "PBXSourcesBuildPhase" ? 1 : 2);
        const theirs = refsIn(all, phase(all, host, isa));
        for (const ref of mine) assert.ok(theirs.includes(ref), "a shared file has a second file reference");
        const buildFiles = list(phase(all, target, isa), "files");
        assert.ok(!buildFiles.some((key) => list(phase(all, host, isa), "files").includes(key)), "a build file is in two targets");
      }
    });
  });
});

test("without the watch app, or opted out, the project stays byte-identical", async () => {
  const original = await readFile(realProject, "utf8");
  await withProject(async (path) => {
    const { stderr } = await configure(widgets, path);
    assert.equal(await readFile(path, "utf8"), original);
    assert.equal(stderr.trim().split("\n").length, 1);
    assert.match(stderr, /no Apple Watch app/);
  });
  await withProject(async (path) => {
    await configure(watch, path);
    const watched = await readFile(path, "utf8");
    const { stderr } = await configure(widgets, path, { POLYTH_IOS_WATCH_WIDGETS: "0" });
    assert.equal(await readFile(path, "utf8"), watched);
    assert.match(stderr, /POLYTH_IOS_WATCH_WIDGETS=0/);
  });
});

test("the four patches compose in every order with widgets after watch, and stay idempotent", async () => {
  const permutations = (items: string[]): string[][] =>
    items.length < 2 ? [items] : items.flatMap((item) => permutations(items.filter((other) => other !== item)).map((rest) => [item, ...rest]));
  const orders = permutations([notificationService, liveActivity, watch, widgets])
    .filter((order) => order.indexOf(watch) < order.indexOf(widgets));
  assert.equal(orders.length, 12);
  for (const order of orders) {
    await withProject(async (path) => {
      for (const file of order) await configure(file, path);
      const text = await readFile(path, "utf8");
      const all = assertClosedGraph(text);
      for (const name of ["NotificationService", "PolythLiveActivity", "PolythWatch", "PolythWatchWidgets"]) {
        assert.ok(targetNamed(all, name), `${name} target missing`);
      }
      for (const file of order) {
        await configure(file, path);
        assert.equal(await readFile(path, "utf8"), text);
      }
    });
  }
});

test("a project of an unknown shape is refused, not guessed", async () => {
  await withProject(async (path) => {
    await configure(watch, path);
    const watched = await readFile(path, "utf8");
    await writeFile(path, watched.replace("/* End PBXGroup section */", "/* End PBXGroup section changed */"));
    await assert.rejects(configure(widgets, path), /Xcode project shape changed/);
    await writeFile(path, `${watched}\n// ${PREFIX}000000000001\n`);
    await assert.rejects(configure(widgets, path), /partially patched/);
  });
});

test("a shared file the watch patch did not add is refused", async () => {
  await withSources(async (dir) => {
    await withProject(async (path) => {
      await configure(watch, path, {}, dir);
      await writeFile(join(dir, "PolythWatchShared", "Zed.swift"), "// late\n");
      await assert.rejects(configure(widgets, path, {}, dir), /shared file Zed\.swift/);
    });
  });
});

test("the widgets' Info.plist and entitlements declare a WidgetKit extension sharing one keychain group", async () => {
  const info = await readFile(join(iosApp, "PolythWatchWidgets/Info.plist"), "utf8");
  assert.match(info, /<key>NSExtensionPointIdentifier<\/key>\s*<string>com\.apple\.widgetkit-extension<\/string>/);
  assert.match(info, /<key>AppIdentifierPrefix<\/key>\s*<string>\$\(AppIdentifierPrefix\)<\/string>/);
  const entitlements = await readFile(join(iosApp, "PolythWatchWidgets/PolythWatchWidgets.entitlements"), "utf8");
  assert.deepEqual([...entitlements.matchAll(/<(key|string)>([^<]+)</g)].map((match) => match[2]),
    ["keychain-access-groups", "$(AppIdentifierPrefix)com.polyth.mobile.watchkitapp.shared"]);
  assert.ok((await readdir(join(iosApp, "PolythWatchWidgets"))).some((name) => name.endsWith(".swift")));
});
