#!/usr/bin/env node
// Adds the PolythWatch watchOS app (the companion Apple Watch app) to the Xcode
// project: target, file references for every Swift file and resource in
// ios/App/PolythWatch and ios/App/PolythWatchShared (compiled into the widgets
// too, see configure-ios-watch-widgets.mjs), the asset catalog, build phases, configurations, the App dependency and its
// own "Embed Watch Content" phase (Watch/ inside the iOS app). It also adds
// App/PolythWatchBridge.swift (the iPhone side of the watch link) to the App
// target. That bridge is added ONLY here: AppDelegate finds the class by name at
// runtime, so a build without the watch app never compiles it.
// Idempotent, throws on an unknown project shape, and works in any order
// relative to configure-ios-notification-service.mjs and
// configure-ios-live-activity.mjs (it leaves their anchors intact).
//
// POLYTH_IOS_WATCH=0 leaves the project untouched, so the app builds without
// the watch app.
import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT = resolve(here, "../ios/App/App.xcodeproj/project.pbxproj");
const DEFAULT_IOS_APP = resolve(here, "../ios/App");

const PREFIX = "A2D15C0D2F5D";
const id = (n) => `${PREFIX}${n.toString(16).toUpperCase().padStart(12, "0")}`;
export const IDS = {
  productRef: id(1),
  group: id(2),
  assetsRef: id(3),
  assetsBuild: id(4),
  embedBuild: id(5),
  sources: id(6),
  frameworks: id(7),
  resources: id(8),
  target: id(9),
  configList: id(10),
  debug: id(11),
  release: id(12),
  proxy: id(13),
  dependency: id(14),
  embedPhase: id(15),
  bridgeRef: id(16),
  bridgeBuild: id(17),
  plistRef: id(18),
  entitlementsRef: id(19),
};
/** Not in IDS: the group only exists when the shared folder has files. */
export const SHARED_GROUP_ID = id(20);
/** Per-file ids start here: file ref 0x100 + 2i, build file 0x100 + 2i + 1. */
const FILE_BASE = 0x100;
// The same ref/build pairs for shared Swift files and for resources: string
// catalogs and the privacy manifest App Store Connect asks for.
const SHARED_BASE = 0x400;
const RESOURCE_BASE = 0x500;
const SHARED_RESOURCE_BASE = 0x600;
const RESOURCE_TYPES = { ".xcstrings": "text.json.xcstrings", ".xcprivacy": "text.xml" };

// Existing objects of the Capacitor project this patch attaches to.
const APP_TARGET = "504EC3031FED79650016851F";
const PROJECT = "504EC2FC1FED79650016851F";
const MAIN_GROUP_APP = "504EC3061FED79650016851F";
const APP_RESOURCES_PHASE = "504EC3021FED79650016851F";
const APP_SOURCES_PHASE = "504EC3001FED79650016851F";

const NAME = "PolythWatch";
const SHARED = "PolythWatchShared";
const BRIDGE = "PolythWatchBridge.swift";
const BUNDLE_ID = "com.polyth.mobile.watchkitapp";
const COMPANION_ID = "com.polyth.mobile";
const EMBED = "Embed Watch Content";

function once(source, marker, what) {
  const first = source.indexOf(marker);
  if (first < 0 || source.indexOf(marker, first + 1) >= 0) {
    throw new Error(`Xcode project shape changed (${what}); cannot install ${NAME} safely.`);
  }
  return first;
}

function after(source, marker, text, what) {
  const at = once(source, marker, what) + marker.length;
  return source.slice(0, at) + text + source.slice(at);
}

function before(source, marker, text, what) {
  const at = once(source, marker, what);
  return source.slice(0, at) + text + source.slice(at);
}

/** Adds `objects` to an existing `name` section, or opens that section right
 *  after the end of `anchorSection` (the other patches create some too). */
function intoSection(source, name, objects, anchorSection) {
  const end = `/* End ${name} section */\n`;
  const at = source.indexOf(end);
  if (at >= 0) return source.slice(0, at) + objects + source.slice(at);
  return after(source, `/* End ${anchorSection} section */\n`,
    `\n/* Begin ${name} section */\n${objects}${end}`, `${anchorSection} section end`);
}

/** Rewrites the body of one top-level object, located by its unique header. */
function editObject(source, header, what, edit) {
  const start = once(source, header, what);
  const end = source.indexOf("\n\t\t};\n", start);
  if (end < 0) throw new Error(`Xcode project shape changed (${what} end); cannot install ${NAME} safely.`);
  const body = source.slice(start, end);
  return source.slice(0, start) + edit(body) + source.slice(end);
}

/** Files with this extension directly inside `folder` (none when it is absent), sorted. */
function filesIn(iosAppDir, folder, extension) {
  const dir = join(iosAppDir, folder);
  return existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(extension)).map((entry) => entry.name).sort()
    : [];
}

const resourcesIn = (iosAppDir, folder) =>
  Object.keys(RESOURCE_TYPES).flatMap((extension) => filesIn(iosAppDir, folder, extension));

const numbered = (names, base) => names.map((name, i) => ({ name, ref: id(base + 2 * i), build: id(base + 2 * i + 1) }));

/** Every Swift file directly inside PolythWatch/, sorted; the app entry must be there. */
export function watchSources(iosAppDir = DEFAULT_IOS_APP) {
  const dir = join(iosAppDir, NAME);
  const files = filesIn(iosAppDir, NAME, ".swift");
  if (files.length === 0) throw new Error(`${NAME}: no Swift file in ${dir}; cannot install the watch app.`);
  if (!files.includes("PolythWatchApp.swift")) throw new Error(`${NAME}: ${dir} has no PolythWatchApp.swift; cannot install the watch app.`);
  return files;
}

/** The files of PolythWatchShared/ with the file reference ids this patch gives
 *  them: the watch target and its widgets both compile them. */
export function sharedFiles(iosAppDir = DEFAULT_IOS_APP) {
  return {
    sources: numbered(filesIn(iosAppDir, SHARED, ".swift"), SHARED_BASE),
    resources: numbered(resourcesIn(iosAppDir, SHARED), SHARED_RESOURCE_BASE),
  };
}

const fileReference = ({ ref, name }, type) =>
  `\t\t${ref} /* ${name} */ = {isa = PBXFileReference; lastKnownFileType = ${type}; path = ${name}; sourceTree = "<group>"; };\n`;
const buildFile = ({ build, ref, name }, phase) =>
  `\t\t${build} /* ${name} in ${phase} */ = {isa = PBXBuildFile; fileRef = ${ref} /* ${name} */; };\n`;
const listed = ({ ref, name }) => `\t\t\t\t${ref} /* ${name} */,\n`;
const built = (phase) => ({ build, name }) => `\t\t\t\t${build} /* ${name} in ${phase} */,\n`;

function configuration(objectId, name) {
  const debug = name === "Debug";
  return `\t\t${objectId} /* ${name} */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
\t\t\t\tASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME = AccentColor;
\t\t\t\tCODE_SIGN_ENTITLEMENTS = ${NAME}/${NAME}.entitlements;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
\t\t\t\tDEBUG_INFORMATION_FORMAT = ${debug ? "dwarf" : '"dwarf-with-dsym"'};
\t\t\t\tENABLE_PREVIEWS = NO;
\t\t\t\tGENERATE_INFOPLIST_FILE = YES;
\t\t\t\tINFOPLIST_FILE = ${NAME}/Info.plist;
\t\t\t\tINFOPLIST_KEY_CFBundleDisplayName = Polyth;
\t\t\t\tINFOPLIST_KEY_NSMicrophoneUsageDescription = "Polyth records your voice to dictate a message to your agents.";
\t\t\t\tINFOPLIST_KEY_WKApplication = YES;
\t\t\t\tINFOPLIST_KEY_WKCompanionAppBundleIdentifier = ${COMPANION_ID};
\t\t\t\tINFOPLIST_KEY_WKRunsIndependentlyOfCompanionApp = YES;
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = "$(inherited) @executable_path/Frameworks";
\t\t\t\tMARKETING_VERSION = 1.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${BUNDLE_ID};
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSDKROOT = watchos;
\t\t\t\tSKIP_INSTALL = YES;
\t\t\t\tSWIFT_ACTIVE_COMPILATION_CONDITIONS = ${debug ? "DEBUG" : '""'};
\t\t\t\tSWIFT_OPTIMIZATION_LEVEL = ${debug ? '"-Onone"' : '"-O"'};
\t\t\t\tSWIFT_VERSION = 5.0;
\t\t\t\tTARGETED_DEVICE_FAMILY = 4;
\t\t\t\tWATCHOS_DEPLOYMENT_TARGET = 10.0;
\t\t\t};
\t\t\tname = ${name};
\t\t};
`;
}

/** Returns the patched project text (identical text when already patched). */
export function patchProject(project, { iosAppDir = DEFAULT_IOS_APP } = {}) {
  const present = Object.values(IDS).filter((value) => project.includes(value));
  if (present.length === Object.values(IDS).length && project.includes(`${IDS.target} /* ${NAME} */ = {`)) {
    return project;
  }
  if (present.length > 0) {
    throw new Error(`Xcode project is partially patched for ${NAME}; restore project.pbxproj and retry.`);
  }
  const sources = numbered(watchSources(iosAppDir), FILE_BASE);
  const resources = numbered(resourcesIn(iosAppDir, NAME), RESOURCE_BASE);
  const shared = sharedFiles(iosAppDir);
  for (const [own, other] of [[sources, shared.sources], [resources, shared.resources]]) {
    const twice = own.find((file) => other.some((candidate) => candidate.name === file.name));
    if (twice) throw new Error(`${NAME}: ${twice.name} is in both ${NAME}/ and ${SHARED}/; rename one of them.`);
  }
  const allSources = [...sources, ...shared.sources];
  const allResources = [...resources, ...shared.resources];
  const hasShared = shared.sources.length + shared.resources.length > 0;
  if (!existsSync(join(iosAppDir, "App", BRIDGE))) {
    throw new Error(`${NAME}: App/${BRIDGE} is missing; cannot install the watch app.`);
  }

  let p = project;
  p = before(p, "/* End PBXBuildFile section */\n",
    allSources.map((file) => buildFile(file, "Sources")).join("")
    + allResources.map((file) => buildFile(file, "Resources")).join("")
    + `\t\t${IDS.assetsBuild} /* Assets.xcassets in Resources */ = {isa = PBXBuildFile; fileRef = ${IDS.assetsRef} /* Assets.xcassets */; };\n`
    + `\t\t${IDS.bridgeBuild} /* ${BRIDGE} in Sources */ = {isa = PBXBuildFile; fileRef = ${IDS.bridgeRef} /* ${BRIDGE} */; };\n`
    + `\t\t${IDS.embedBuild} /* ${NAME}.app in ${EMBED} */ = {isa = PBXBuildFile; fileRef = ${IDS.productRef} /* ${NAME}.app */; settings = {ATTRIBUTES = (RemoveHeadersOnCopy, ); }; };\n`,
    "PBXBuildFile section");

  p = intoSection(p, "PBXContainerItemProxy", `\t\t${IDS.proxy} /* PBXContainerItemProxy */ = {
\t\t\tisa = PBXContainerItemProxy;
\t\t\tcontainerPortal = ${PROJECT} /* Project object */;
\t\t\tproxyType = 1;
\t\t\tremoteGlobalIDString = ${IDS.target};
\t\t\tremoteInfo = ${NAME};
\t\t};
`, "PBXBuildFile");

  p = intoSection(p, "PBXCopyFilesBuildPhase", `\t\t${IDS.embedPhase} /* ${EMBED} */ = {
\t\t\tisa = PBXCopyFilesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tdstPath = "$(CONTENTS_FOLDER_PATH)/Watch";
\t\t\tdstSubfolderSpec = 16;
\t\t\tfiles = (
\t\t\t\t${IDS.embedBuild} /* ${NAME}.app in ${EMBED} */,
\t\t\t);
\t\t\tname = "${EMBED}";
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
`, "PBXContainerItemProxy");

  p = before(p, "/* End PBXFileReference section */\n",
    allSources.map((file) => fileReference(file, "sourcecode.swift")).join("")
    + allResources.map((file) => fileReference(file, RESOURCE_TYPES[extname(file.name)])).join("")
    + fileReference({ ref: IDS.plistRef, name: "Info.plist" }, "text.plist.xml")
    + fileReference({ ref: IDS.entitlementsRef, name: `${NAME}.entitlements` }, "text.plist.entitlements")
    + `\t\t${IDS.assetsRef} /* Assets.xcassets */ = {isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = Assets.xcassets; sourceTree = "<group>"; };\n`
    + `\t\t${IDS.bridgeRef} /* ${BRIDGE} */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = ${BRIDGE}; sourceTree = "<group>"; };\n`
    + `\t\t${IDS.productRef} /* ${NAME}.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = ${NAME}.app; sourceTree = BUILT_PRODUCTS_DIR; };\n`,
    "PBXFileReference section");

  p = before(p, "/* End PBXFrameworksBuildPhase section */\n",
    `\t\t${IDS.frameworks} /* Frameworks */ = {
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
`, "PBXFrameworksBuildPhase section");

  // Groups: the watch folder beside App, its product beside App.app, the
  // bridge inside the App group.
  p = after(p, `\t\t\t\t${MAIN_GROUP_APP} /* App */,\n`, `\t\t\t\t${IDS.group} /* ${NAME} */,\n`
    + (hasShared ? `\t\t\t\t${SHARED_GROUP_ID} /* ${SHARED} */,\n` : ""), "main group children");
  p = after(p, `\t\t\t\t504EC3041FED79650016851F /* App.app */,\n`, `\t\t\t\t${IDS.productRef} /* ${NAME}.app */,\n`, "Products group children");
  p = editObject(p, `\t\t${MAIN_GROUP_APP} /* App */ = {\n\t\t\tisa = PBXGroup;\n`, "App PBXGroup", (body) =>
    before(body, "\t\t\t);\n", `\t\t\t\t${IDS.bridgeRef} /* ${BRIDGE} */,\n`, "App group children end"));
  p = before(p, "/* End PBXGroup section */\n",
    `\t\t${IDS.group} /* ${NAME} */ = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
${[...sources, ...resources].map(listed).join("")}\t\t\t\t${IDS.assetsRef} /* Assets.xcassets */,
\t\t\t\t${IDS.plistRef} /* Info.plist */,
\t\t\t\t${IDS.entitlementsRef} /* ${NAME}.entitlements */,
\t\t\t);
\t\t\tpath = ${NAME};
\t\t\tsourceTree = "<group>";
\t\t};
` + (hasShared ? `\t\t${SHARED_GROUP_ID} /* ${SHARED} */ = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
${[...shared.sources, ...shared.resources].map(listed).join("")}\t\t\t);
\t\t\tpath = ${SHARED};
\t\t\tsourceTree = "<group>";
\t\t};
` : ""), "PBXGroup section");

  // App target: embed phase before Resources, dependency at the head of the
  // list (the same anchors the other two patches use stay unique).
  p = editObject(p, `\t\t${APP_TARGET} /* App */ = {\n\t\t\tisa = PBXNativeTarget;\n`, "App PBXNativeTarget", (body) => {
    let next = before(body, `\t\t\t\t${APP_RESOURCES_PHASE} /* Resources */,\n`,
      `\t\t\t\t${IDS.embedPhase} /* ${EMBED} */,\n`, "App target buildPhases");
    next = after(next, "\t\t\tdependencies = (\n", `\t\t\t\t${IDS.dependency} /* PBXTargetDependency */,\n`, "App target dependencies");
    return next;
  });
  p = before(p, "/* End PBXNativeTarget section */\n",
    `\t\t${IDS.target} /* ${NAME} */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = ${IDS.configList} /* Build configuration list for PBXNativeTarget "${NAME}" */;
\t\t\tbuildPhases = (
\t\t\t\t${IDS.sources} /* Sources */,
\t\t\t\t${IDS.frameworks} /* Frameworks */,
\t\t\t\t${IDS.resources} /* Resources */,
\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t);
\t\t\tname = ${NAME};
\t\t\tproductName = ${NAME};
\t\t\tproductReference = ${IDS.productRef} /* ${NAME}.app */;
\t\t\tproductType = "com.apple.product-type.application";
\t\t};
`, "PBXNativeTarget section");

  p = after(p, `\t\t\t\t\t${APP_TARGET} = {\n\t\t\t\t\t\tCreatedOnToolsVersion = 9.2;\n\t\t\t\t\t\tLastSwiftMigration = 1100;\n\t\t\t\t\t\tProvisioningStyle = Automatic;\n\t\t\t\t\t};\n`,
    `\t\t\t\t\t${IDS.target} = {\n\t\t\t\t\t\tCreatedOnToolsVersion = 15.0;\n\t\t\t\t\t\tProvisioningStyle = Automatic;\n\t\t\t\t\t};\n`, "TargetAttributes");
  p = after(p, `\t\t\ttargets = (\n\t\t\t\t${APP_TARGET} /* App */,\n`,
    `\t\t\t\t${IDS.target} /* ${NAME} */,\n`, "project targets");

  p = before(p, "/* End PBXResourcesBuildPhase section */\n",
    `\t\t${IDS.resources} /* Resources */ = {
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t\t${IDS.assetsBuild} /* Assets.xcassets in Resources */,
${allResources.map(built("Resources")).join("")}\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
`, "PBXResourcesBuildPhase section");

  p = editObject(p, `\t\t${APP_SOURCES_PHASE} /* Sources */ = {\n\t\t\tisa = PBXSourcesBuildPhase;\n`, "App PBXSourcesBuildPhase", (body) =>
    before(body, "\t\t\t);\n", `\t\t\t\t${IDS.bridgeBuild} /* ${BRIDGE} in Sources */,\n`, "App sources end"));
  p = before(p, "/* End PBXSourcesBuildPhase section */\n",
    `\t\t${IDS.sources} /* Sources */ = {
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
${allSources.map(built("Sources")).join("")}\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
`, "PBXSourcesBuildPhase section");
  p = intoSection(p, "PBXTargetDependency", `\t\t${IDS.dependency} /* PBXTargetDependency */ = {
\t\t\tisa = PBXTargetDependency;
\t\t\ttarget = ${IDS.target} /* ${NAME} */;
\t\t\ttargetProxy = ${IDS.proxy} /* PBXContainerItemProxy */;
\t\t};
`, "PBXSourcesBuildPhase");

  p = before(p, "/* End XCBuildConfiguration section */\n",
    configuration(IDS.debug, "Debug") + configuration(IDS.release, "Release"), "XCBuildConfiguration section");
  p = before(p, "/* End XCConfigurationList section */\n",
    `\t\t${IDS.configList} /* Build configuration list for PBXNativeTarget "${NAME}" */ = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t${IDS.debug} /* Debug */,
\t\t\t\t${IDS.release} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t};
`, "XCConfigurationList section");
  return p;
}

export async function configureWatch({ projectPath = DEFAULT_PROJECT, iosAppDir = DEFAULT_IOS_APP, env = process.env } = {}) {
  if (env.POLYTH_IOS_WATCH === "0") {
    console.warn("configure-ios-watch: POLYTH_IOS_WATCH=0, building the app without the Apple Watch app.");
    return false;
  }
  const project = await readFile(projectPath, "utf8");
  const patched = patchProject(project, { iosAppDir });
  if (patched === project) return false;
  await writeFile(projectPath, patched);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await configureWatch({
    projectPath: process.argv[2] ? resolve(process.argv[2]) : DEFAULT_PROJECT,
    iosAppDir: process.argv[3] ? resolve(process.argv[3]) : DEFAULT_IOS_APP,
  });
}
