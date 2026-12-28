#!/usr/bin/env node
// Adds the PolythWatchWidgets WidgetKit extension (watch face complications and
// Smart Stack) to the Xcode project: target, file references for ios/App/
// PolythWatchWidgets, build phases, configurations, and the PolythWatch target's
// dependency and embed phase. It also compiles PolythWatchShared into the
// extension, through the file references configure-ios-watch.mjs made, so it
// runs after that script. Idempotent, throws on an unknown project shape, and
// works in any order relative to the other patches.
//
// The project is left untouched without the watch app (POLYTH_IOS_WATCH=0) and
// with POLYTH_IOS_WATCH_WIDGETS=0.
import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { IDS as WATCH_IDS, sharedFiles } from "./configure-ios-watch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT = resolve(here, "../ios/App/App.xcodeproj/project.pbxproj");
const DEFAULT_IOS_APP = resolve(here, "../ios/App");

const PREFIX = "A2D15C0D2F5E";
const id = (n) => `${PREFIX}${n.toString(16).toUpperCase().padStart(12, "0")}`;
export const IDS = {
  productRef: id(1),
  group: id(2),
  plistRef: id(3),
  entitlementsRef: id(4),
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
};
// Per file: ref base + 2i, build file base + 2i + 1. Shared files already have
// a ref, so they only get a second build file at base + i.
const SOURCE_BASE = 0x100;
const RESOURCE_BASE = 0x200;
const SHARED_SOURCE_BASE = 0x400;
const SHARED_RESOURCE_BASE = 0x600;

const PROJECT = "504EC2FC1FED79650016851F";
const APP_TARGET = "504EC3031FED79650016851F";
const MAIN_GROUP_APP = "504EC3061FED79650016851F";

const NAME = "PolythWatchWidgets";
const HOST = "PolythWatch";
const BUNDLE_ID = "com.polyth.mobile.watchkitapp.widgets";
const EMBED = "Embed Foundation Extensions";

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
 *  after the end of `anchorSection`. */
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

/** Swift files, and the asset and string catalogs, directly inside PolythWatchWidgets/. */
function widgetFiles(iosAppDir) {
  const dir = join(iosAppDir, NAME);
  const names = existsSync(dir) ? readdirSync(dir).sort() : [];
  const sources = names.filter((name) => name.endsWith(".swift"));
  if (sources.length === 0) throw new Error(`${NAME}: no Swift file in ${dir}; cannot install the watch widgets.`);
  const resources = names.filter((name) => name.endsWith(".xcassets") || name.endsWith(".xcstrings"));
  const numbered = (list, base) => list.map((name, i) => ({ name, ref: id(base + 2 * i), build: id(base + 2 * i + 1) }));
  return { sources: numbered(sources, SOURCE_BASE), resources: numbered(resources, RESOURCE_BASE) };
}

const fileType = (name) => name.endsWith(".swift") ? "sourcecode.swift"
  : name.endsWith(".xcassets") ? "folder.assetcatalog" : "text.json.xcstrings";
const fileReference = ({ ref, name }, type = fileType(name)) =>
  `\t\t${ref} /* ${name} */ = {isa = PBXFileReference; lastKnownFileType = ${type}; path = ${name}; sourceTree = "<group>"; };\n`;
const buildFile = (phase) => ({ build, ref, name }) =>
  `\t\t${build} /* ${name} in ${phase} */ = {isa = PBXBuildFile; fileRef = ${ref} /* ${name} */; };\n`;
const built = (phase) => ({ build, name }) => `\t\t\t\t${build} /* ${name} in ${phase} */,\n`;

function configuration(objectId, name) {
  const debug = name === "Debug";
  return `\t\t${objectId} /* ${name} */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tAPPLICATION_EXTENSION_API_ONLY = YES;
\t\t\t\tCODE_SIGN_ENTITLEMENTS = ${NAME}/${NAME}.entitlements;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
\t\t\t\tDEBUG_INFORMATION_FORMAT = ${debug ? "dwarf" : '"dwarf-with-dsym"'};
\t\t\t\tENABLE_PREVIEWS = NO;
\t\t\t\tGENERATE_INFOPLIST_FILE = YES;
\t\t\t\tINFOPLIST_FILE = ${NAME}/Info.plist;
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = "$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks";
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

const hasWatchTarget = (project) => project.includes(`/* ${HOST} */ = {\n\t\t\tisa = PBXNativeTarget;`);

/** Returns the patched project text (identical text when already patched, or
 *  when the project has no watch app). */
export function patchProject(project, { iosAppDir = DEFAULT_IOS_APP } = {}) {
  const present = Object.values(IDS).filter((value) => project.includes(value));
  if (present.length === Object.values(IDS).length && project.includes(`${IDS.target} /* ${NAME} */ = {`)) {
    return project;
  }
  if (present.length > 0) {
    throw new Error(`Xcode project is partially patched for ${NAME}; restore project.pbxproj and retry.`);
  }
  if (!hasWatchTarget(project)) return project;

  const own = widgetFiles(iosAppDir);
  const shared = sharedFiles(iosAppDir);
  for (const file of [...shared.sources, ...shared.resources]) {
    once(project, `\t\t${file.ref} /* ${file.name} */ = {isa = PBXFileReference;`, `shared file ${file.name}`);
    if ([...own.sources, ...own.resources].some((candidate) => candidate.name === file.name)) {
      throw new Error(`${NAME}: ${file.name} is in both ${NAME}/ and PolythWatchShared/; rename one of them.`);
    }
  }
  const again = (files, base) => files.map((file, i) => ({ ...file, build: id(base + i) }));
  const sources = [...own.sources, ...again(shared.sources, SHARED_SOURCE_BASE)];
  const resources = [...own.resources, ...again(shared.resources, SHARED_RESOURCE_BASE)];

  let p = project;
  p = before(p, "/* End PBXBuildFile section */\n",
    sources.map(buildFile("Sources")).join("")
    + resources.map(buildFile("Resources")).join("")
    + `\t\t${IDS.embedBuild} /* ${NAME}.appex in ${EMBED} */ = {isa = PBXBuildFile; fileRef = ${IDS.productRef} /* ${NAME}.appex */; settings = {ATTRIBUTES = (RemoveHeadersOnCopy, ); }; };\n`,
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
\t\t\tdstPath = "";
\t\t\tdstSubfolderSpec = 13;
\t\t\tfiles = (
\t\t\t\t${IDS.embedBuild} /* ${NAME}.appex in ${EMBED} */,
\t\t\t);
\t\t\tname = "${EMBED}";
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
`, "PBXContainerItemProxy");

  p = before(p, "/* End PBXFileReference section */\n",
    [...own.sources, ...own.resources].map((file) => fileReference(file)).join("")
    + fileReference({ ref: IDS.plistRef, name: "Info.plist" }, "text.plist.xml")
    + fileReference({ ref: IDS.entitlementsRef, name: `${NAME}.entitlements` }, "text.plist.entitlements")
    + `\t\t${IDS.productRef} /* ${NAME}.appex */ = {isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = ${NAME}.appex; sourceTree = BUILT_PRODUCTS_DIR; };\n`,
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

  // Groups: the extension folder beside App, its product beside App.app.
  p = after(p, `\t\t\t\t${MAIN_GROUP_APP} /* App */,\n`, `\t\t\t\t${IDS.group} /* ${NAME} */,\n`, "main group children");
  p = after(p, `\t\t\t\t504EC3041FED79650016851F /* App.app */,\n`, `\t\t\t\t${IDS.productRef} /* ${NAME}.appex */,\n`, "Products group children");
  p = before(p, "/* End PBXGroup section */\n",
    `\t\t${IDS.group} /* ${NAME} */ = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
${[...own.sources, ...own.resources].map(({ ref, name }) => `\t\t\t\t${ref} /* ${name} */,\n`).join("")}\t\t\t\t${IDS.plistRef} /* Info.plist */,
\t\t\t\t${IDS.entitlementsRef} /* ${NAME}.entitlements */,
\t\t\t);
\t\t\tpath = ${NAME};
\t\t\tsourceTree = "<group>";
\t\t};
`, "PBXGroup section");

  // The watch app embeds the extension after its resources and depends on it.
  p = editObject(p, `\t\t${WATCH_IDS.target} /* ${HOST} */ = {\n\t\t\tisa = PBXNativeTarget;\n`, `${HOST} PBXNativeTarget`, (body) => {
    let next = after(body, `\t\t\t\t${WATCH_IDS.resources} /* Resources */,\n`,
      `\t\t\t\t${IDS.embedPhase} /* ${EMBED} */,\n`, `${HOST} target buildPhases`);
    next = after(next, "\t\t\tdependencies = (\n", `\t\t\t\t${IDS.dependency} /* PBXTargetDependency */,\n`, `${HOST} target dependencies`);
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
\t\t\tproductReference = ${IDS.productRef} /* ${NAME}.appex */;
\t\t\tproductType = "com.apple.product-type.app-extension";
\t\t};
`, "PBXNativeTarget section");

  p = after(p, `\t\t\t\t\t${APP_TARGET} = {\n\t\t\t\t\t\tCreatedOnToolsVersion = 9.2;\n\t\t\t\t\t\tLastSwiftMigration = 1100;\n\t\t\t\t\t\tProvisioningStyle = Automatic;\n\t\t\t\t\t};\n`,
    `\t\t\t\t\t${IDS.target} = {\n\t\t\t\t\t\tCreatedOnToolsVersion = 15.0;\n\t\t\t\t\t\tProvisioningStyle = Automatic;\n\t\t\t\t\t};\n`, "TargetAttributes");
  p = after(p, `\t\t\ttargets = (\n\t\t\t\t${APP_TARGET} /* App */,\n`, `\t\t\t\t${IDS.target} /* ${NAME} */,\n`, "project targets");

  p = before(p, "/* End PBXResourcesBuildPhase section */\n",
    `\t\t${IDS.resources} /* Resources */ = {
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
${resources.map(built("Resources")).join("")}\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
`, "PBXResourcesBuildPhase section");
  p = before(p, "/* End PBXSourcesBuildPhase section */\n",
    `\t\t${IDS.sources} /* Sources */ = {
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
${sources.map(built("Sources")).join("")}\t\t\t);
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

export async function configureWatchWidgets({ projectPath = DEFAULT_PROJECT, iosAppDir = DEFAULT_IOS_APP, env = process.env } = {}) {
  if (env.POLYTH_IOS_WATCH_WIDGETS === "0") {
    console.warn("configure-ios-watch-widgets: POLYTH_IOS_WATCH_WIDGETS=0, building the watch app without its widgets.");
    return false;
  }
  const project = await readFile(projectPath, "utf8");
  if (!hasWatchTarget(project) && !project.includes(PREFIX)) {
    console.warn("configure-ios-watch-widgets: the project has no Apple Watch app, so no watch widgets.");
    return false;
  }
  const patched = patchProject(project, { iosAppDir });
  if (patched === project) return false;
  await writeFile(projectPath, patched);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await configureWatchWidgets({
    projectPath: process.argv[2] ? resolve(process.argv[2]) : DEFAULT_PROJECT,
    iosAppDir: process.argv[3] ? resolve(process.argv[3]) : DEFAULT_IOS_APP,
  });
}
