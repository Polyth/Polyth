// Every package outside the framework is removable: deleting `packages/<id>`
// (and rebuilding) must leave the rest of Polyth building and booting, and the
// package's data must live where the residue sweep can find it. New packages
// are removable by default; joining FRAMEWORK_PACKAGES is a reviewed decision.
// Rules: .agents/skills/polyth-packages/package-structure.md §0.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");

/** Framework packages: the host's own seams and the shared services many
 *  features build on. Anything here may be referenced from anywhere. */
const FRAMEWORK_PACKAGES: Readonly<Record<string, string>> = {
  contracts: "shared DTO and seam vocabulary",
  kernel: "plugin kernel",
  session: "canonical sessions and the browser API client",
  tenancy: "Spaces, storage paths and audit",
  outbound: "outbound network broker",
  server: "composition root",
  "web-sdk": "browser package seam",
  "package-sdk": "managed extension SDK",
  plugins: "package discovery, lifecycle and managed installs",
  identity: "accounts and CLI tokens",
  "control-plane": "deployment control plane",
  "harness-runtime": "runtime supervision for every harness",
  "backend-opencode": "core runtime the host provisions",
  opencode: "core OpenCode configuration surface",
  models: "model catalogs and the shared model picker",
  permissions: "approval and full-access policy",
  judgment: "verdict engine used by permissions and orchestration packages",
  "secure-safe": "credential boundary resolved by the host shell broker",
  terminal: "composer shell broker and terminals",
  files: "workspace files and host browsing",
  editor: "core resource editor",
  git: "repository state, diffs and review anchors",
  hotkeys: "shell keymap",
  todos: "todo normalizer shared by every harness adapter",
  "standing-chat": "the endless conversation with one counterpart: routes and canvas shared by the coach and agents",
  commands: "composer command catalog",
  "code-hosting": "forge DTOs shared by the session API and forge packages",
  tunnel: "Polyth Link host",
  "pairing-qr": "device pairing codec for the mobile app",
  "push-relay": "push notification relay",
  cli: "polyth command line, shipped by the desktop app",
  "polyth-mcp": "agent tool MCP bridge",
};

/**
 * Reviewed places outside a removable package that still name it. Each entry
 * is debt with an owner-visible reason; the test fails when an entry stops
 * being needed so the list only shrinks.
 */
const KNOWN_REFERENCES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // Gate lists name packages but drop entries whose package is absent.
  "scripts/ci/release-quality.mjs": {
    "backend-commandcode": "presence-filtered gate test",
    "custom-titles": "presence-filtered gate test",
    "judgment-jev": "presence-filtered gate test",
    "judgment-local": "presence-filtered gate test",
    "peak-pricing": "presence-filtered gate tests",
    "web-search": "presence-filtered gate tests",
  },
  // A glob exclusion of a missing file is a no-op.
  "scripts/ci/select-tests.mjs": { workflow: "baseline-red exclusion entry" },
};

/** Removable packages that may still write into the shared data root, with
 *  the reason. Everything else uses packageDataDir / spaceStorage. */
const SHARED_ROOT_WRITERS: Readonly<Record<string, string>> = {
  // Harness adapters hand the root to harness-runtime, the framework owner of
  // runtime/<harnessId> directories.
  "backend-antigravity": "passes the root to harness-runtime",
  "backend-claude": "passes the root to harness-runtime",
  "backend-codex": "passes the root to harness-runtime",
  "backend-commandcode": "passes the root to harness-runtime",
  "backend-copilot": "passes the root to harness-runtime",
  "backend-cursor": "passes the root to harness-runtime",
  "backend-deepseek": "passes the root to harness-runtime",
  "backend-grok": "passes the root to harness-runtime",
  "backend-hermes": "passes the root to harness-runtime",
  "backend-omp": "passes the root to harness-runtime",
  "backend-pi": "passes the root to harness-runtime",
  "backend-vibe": "passes the root to harness-runtime",
  dictation: "lists legacy root entries once to adopt its own into packageDataDir",
  workflow: "imports the legacy shared workflows.json once",
};

/** Shipped package code outside `widgets/` that still imports an app module by
 *  path, with the reason. It may only shrink. */
const APP_REACH: Readonly<Record<string, string>> = {
  "packages/session/src/webApi.ts -> apps/web/src/i18n/index.ts":
    "the browser API client words its HTTP errors with the shell catalog",
};

/** Space-root paths a removable package still names only to move its own older
 *  data into its package directory once. They may only shrink. */
const LEGACY_SPACE_DATA: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  browser: { "browser-artifacts": "moved once into its package directory as artifacts" },
  "session-import": { "session-import/ref-key": "moved once into its package directory" },
};

const GENERATED_FROM_DISCOVERY = "// @generated by `npm run i18n:generate`";

interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const packageIds = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")))
  .map((entry) => entry.name)
  .sort();
const manifests = new Map(packageIds.map((id) =>
  [id, JSON.parse(readFileSync(join(root, "packages", id, "package.json"), "utf8")) as Manifest]));
const packageName = (id: string): string => manifests.get(id)?.name ?? `@polyth/${id}`;
const removable = packageIds.filter((id) => !(id in FRAMEWORK_PACKAGES));

const declaresIn = (manifest: Manifest | undefined, name: string): boolean =>
  [manifest?.dependencies, manifest?.devDependencies, manifest?.peerDependencies, manifest?.optionalDependencies]
    .some((deps) => deps !== undefined && name in deps);

const declares = (dependent: string, id: string): boolean => declaresIn(manifests.get(dependent), packageName(id));

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Directory names that only hold dependency trees or ignored build output.
 *  The containment check walks the filesystem so it can also run in a checkout
 *  without Git (for example a `git archive` export used to simulate package
 *  removal); skipping these keeps the file set identical to `git ls-files`. */
const SKIPPED_DIRECTORIES = new Set([
  "node_modules", ".git", ".scratch", "dist", "release", "target",
  "logs", "data", "artifacts", "_inbox", ".polyth", "__pycache__", "coverage",
]);

const SOURCE_FILE = /\.(ts|tsx|mjs|js|cjs|json|css)$/;

/** Repo-relative POSIX paths of files under `directory`, skipping dependency
 *  and build-output trees. */
function walkFiles(directory: string): string[] {
  const files: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(join(current, entry.name));
      } else {
        files.push(relative(root, join(current, entry.name)).split(sep).join("/"));
      }
    }
  };
  visit(directory);
  return files;
}

function trackedSources(): string[] {
  return walkFiles(root).filter((file) => SOURCE_FILE.test(file) && !file.endsWith("package-lock.json")
    && !file.startsWith("docs/"));
}

/** Packages a file reaches through relative specifiers (`../../goals/x.ts`),
 *  which the name pattern alone cannot see. */
const relativeCache = new Map<string, Set<string>>();
function relativeTargets(file: string, source: string): Set<string> {
  let targets = relativeCache.get(file);
  if (targets) return targets;
  targets = new Set();
  for (const match of source.matchAll(/["'`](\.\.?\/[^"'`\s]+)["'`]/g)) {
    const target = relative(root, resolve(root, dirname(file), match[1]!)).split(sep).join("/");
    const id = owningPackage(target);
    if (id) targets.add(id);
  }
  relativeCache.set(file, targets);
  return targets;
}

function owningPackage(file: string): string | null {
  return /^packages\/([^/]+)\//.exec(file)?.[1] ?? null;
}

test("removable packages are named only by their declared dependents", () => {
  const files = trackedSources().map((file) => ({ file, source: readFileSync(join(root, file), "utf8") }));
  const leaks: string[] = [];
  const used = new Set<string>();
  for (const id of removable) {
    const pattern = new RegExp(`["'\`]${escape(packageName(id))}(?:/[^"'\`]*)?["'\`]|packages/${escape(id)}/`);
    for (const { file, source } of files) {
      const owner = owningPackage(file);
      if (owner === id || !(pattern.test(source) || relativeTargets(file, source).has(id))) continue;
      // Regenerated from discovery on every web build (apps/web/generateI18n.ts).
      if (source.startsWith(GENERATED_FROM_DISCOVERY)) continue;
      if (owner !== null && declares(owner, id)) continue;
      if (KNOWN_REFERENCES[file]?.[id] !== undefined) {
        used.add(`${file} -> ${id}`);
        continue;
      }
      leaks.push(`${file} -> ${id}`);
    }
  }
  assert.deepEqual(leaks, [], [
    "a removable package must be self-contained: the host and other packages reach it only through",
    "generic seams (slots, services, discovery). A package that genuinely builds on it declares it",
    "in its package.json dependencies. See .agents/skills/polyth-packages/package-structure.md §0.",
  ].join(" "));
  const stale = Object.entries(KNOWN_REFERENCES)
    .flatMap(([file, ids]) => Object.keys(ids).filter((id) => packageIds.includes(id)).map((id) => `${file} -> ${id}`))
    .filter((key) => !used.has(key));
  assert.deepEqual(stale, [], "remove KNOWN_REFERENCES entries that are no longer needed");
});

test("removable packages keep their data under directories named after their id", () => {
  const offenders: string[] = [];
  for (const id of removable) {
    const src = join(root, "packages", id, "src");
    if (!existsSync(src)) continue;
    const files = walkFiles(src).filter((file) => /\.(ts|tsx|mjs|js)$/.test(file));
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      // `host.storageDir` is the shared deployment root. Removable packages
      // use packageDataDir(host) / adoptLegacyPackageData(host, …) or
      // host.spaceStorage(ctx).packageDir(id) instead.
      if (/\bhost\.storageDir\b/.test(source) && SHARED_ROOT_WRITERS[id] === undefined) offenders.push(file);
    }
  }
  assert.deepEqual(offenders, [], "write package data through packageDataDir(host) or spaceStorage(ctx).packageDir(id)");
  for (const id of Object.keys(SHARED_ROOT_WRITERS)) {
    // An entry for a package removed from this checkout is simply unused.
    assert.ok(!packageIds.includes(id) || removable.includes(id), `${id} in SHARED_ROOT_WRITERS is not a removable package`);
  }
});

test("framework packages never depend on a removable package", () => {
  // A framework package that declares a removable one makes it impossible to
  // remove: the first rule above accepts any declared dependent, so this one
  // keeps the host side (framework packages and the apps) free of them.
  const manifestsToCheck: Array<[string, Manifest]> = [
    ...packageIds.filter((id) => id in FRAMEWORK_PACKAGES).map((id): [string, Manifest] => [`packages/${id}`, manifests.get(id)!]),
    ...readdirSync(join(root, "apps"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(root, "apps", entry.name, "package.json")))
      .map((entry): [string, Manifest] => [`apps/${entry.name}`,
        JSON.parse(readFileSync(join(root, "apps", entry.name, "package.json"), "utf8")) as Manifest]),
    ["package.json", JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Manifest],
  ];
  const offenders: string[] = [];
  for (const [owner, manifest] of manifestsToCheck) {
    for (const id of removable) {
      if (owner !== `packages/${id}` && declaresIn(manifest, packageName(id))) offenders.push(`${owner} -> ${id}`);
    }
  }
  assert.deepEqual(offenders, [], "invert the dependency: the removable package resolves the framework service lazily");
});

/** Relative specifiers in a package file that leave its folder. */
function relativeEscapes(file: string, source: string): string[] {
  const owner = owningPackage(file)!;
  const out: string[] = [];
  for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|@import\s+(?:url\()?)["'`](\.\.?\/[^"'`\s]+)["'`]/g)) {
    const target = relative(root, resolve(root, dirname(file), match[1]!)).split(sep).join("/");
    if (owningPackage(`${target}/`) !== owner) out.push(target);
  }
  return out;
}

const isTestFile = (file: string): boolean => /\/test\/|\.test\.[cm]?[jt]sx?$/.test(file);

test("packages reach other packages only through their declared exports", () => {
  // A relative path into another package skips its `exports` and ties this
  // folder to that one's layout. Removable packages are never reached that way
  // (tests included); shipped code never reaches any other package that way;
  // and server/shared `src` never reaches into an app. Tests of framework
  // packages may still build harnesses from the composition root's internals.
  const offenders: string[] = [];
  const appReachUsed = new Set<string>();
  for (const id of packageIds) {
    for (const file of walkFiles(join(root, "packages", id)).filter((path) => /\.(ts|tsx|mjs|js|cjs|css)$/.test(path))) {
      const source = readFileSync(join(root, file), "utf8");
      for (const target of relativeEscapes(file, source)) {
        const other = owningPackage(`${target}/`);
        const intoRemovable = other !== null && !(other in FRAMEWORK_PACKAGES);
        const shipped = !isTestFile(file);
        // Web widgets reach the shell through the reviewed list in
        // apps/web/test/packageContainment.test.ts; everything else may not.
        const intoApp = other === null && shipped && !/^packages\/[^/]+\/widgets\//.test(file);
        const key = `${file} -> ${target}`;
        if (intoApp && APP_REACH[key] !== undefined) {
          appReachUsed.add(key);
          continue;
        }
        if (intoRemovable || (other !== null && shipped) || intoApp) offenders.push(key);
      }
    }
  }
  // A package left out of the npm workspaces is never linked, so its name
  // resolves nowhere: nothing outside its folder may import it.
  const unlinked = new Set(((JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { workspaces?: string[] }).workspaces ?? [])
    .filter((entry) => entry.startsWith("!packages/")).map((entry) => entry.slice("!packages/".length)));
  for (const id of packageIds.filter((candidate) => unlinked.has(candidate))) {
    const name = new RegExp(`["'\`]${escape(packageName(id))}(?:/[^"'\`]*)?["'\`]`);
    for (const file of trackedSources()) {
      if (owningPackage(file) !== id && file.startsWith("packages/") && name.test(readFileSync(join(root, file), "utf8"))) {
        offenders.push(`${file} -> ${packageName(id)} (not an npm workspace)`);
      }
    }
  }
  assert.deepEqual(offenders, [], "import another package by its name and an exported subpath (add the export if it is missing)");
  assert.deepEqual(Object.keys(APP_REACH).filter((key) => !appReachUsed.has(key)), [], "remove APP_REACH entries that are no longer needed");
});

test("removable packages write Space data only under their own package directory", () => {
  // `host.spaceStorage(ctx).packageDir(id)` is `<space>/packages/<id>`; the
  // residue list and package removal look nowhere else in a Space. A literal
  // first path segment beside the Space root must be that directory.
  const offenders: string[] = [];
  const legacyUsed = new Set<string>();
  const spaceRootChild = [
    /\bspace!?\.storageDir\s*,\s*["'`]([^"'`]+)["'`](?:\s*,\s*["'`]([^"'`]+)["'`])?/g,
    /\b(?:storage|spaceStorage\([^)]*\))\.path\(\s*["'`]([^"'`]+)["'`]/g,
  ];
  for (const id of removable) {
    const src = join(root, "packages", id, "src");
    if (!existsSync(src)) continue;
    for (const file of walkFiles(src).filter((path) => /\.(ts|tsx|mjs|js)$/.test(path) && !isTestFile(path))) {
      const source = readFileSync(join(root, file), "utf8");
      for (const pattern of spaceRootChild) {
        for (const match of source.matchAll(pattern)) {
          const path = match[2] === undefined ? match[1]! : `${match[1]}/${match[2]}`;
          const [first, second = ""] = path.split("/");
          if (first === "packages" && (second === id || second.startsWith("${"))) continue;
          if (LEGACY_SPACE_DATA[id]?.[path] !== undefined) {
            legacyUsed.add(`${id}:${path}`);
            continue;
          }
          offenders.push(`${file} -> <space>/${path}`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [], "keep Space data under spaceStorage(ctx).packageDir(id) and move old files once");
  const stale = Object.entries(LEGACY_SPACE_DATA)
    .filter(([id]) => packageIds.includes(id))
    .flatMap(([id, paths]) => Object.keys(paths).map((path) => `${id}:${path}`))
    .filter((key) => !legacyUsed.has(key));
  assert.deepEqual(stale, [], "remove LEGACY_SPACE_DATA entries that are no longer named");
});

test("framework classification only names packages that exist", () => {
  for (const id of Object.keys(FRAMEWORK_PACKAGES)) {
    assert.ok(packageIds.includes(id), `FRAMEWORK_PACKAGES names missing package ${id}`);
  }
  for (const file of Object.keys(KNOWN_REFERENCES)) {
    assert.ok(existsSync(join(root, file)), `KNOWN_REFERENCES names missing file ${file}`);
  }
});

test("the web shell uses only its own and framework translation keys", async () => {
  // A string key is a reference too: tr("ssh.…") in the shell breaks the
  // build (TranslationKey) once the ssh package and its catalog are gone.
  const owner = new Map<string, string>();
  for (const id of packageIds) {
    const exportsField = (manifests.get(id) as { exports?: Record<string, string> } | undefined)?.exports;
    const pattern = exportsField?.["./i18n/*"];
    if (!pattern) continue;
    const file = join(root, "packages", id, pattern.replaceAll("*", "en"));
    if (!existsSync(file)) continue;
    const catalog = (await import(file) as { en?: Record<string, string> }).en ?? {};
    for (const key of Object.keys(catalog)) owner.set(key, id);
  }
  const offenders: string[] = [];
  const files = walkFiles(join(root, "apps/web/src"))
    .filter((file) => /\.(ts|tsx)$/.test(file) && !file.startsWith("apps/web/src/i18n/"));
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    for (const match of source.matchAll(/\btr\(\s*["']([a-zA-Z][\w.-]*)["']/g)) {
      const id = owner.get(match[1]!);
      if (id && !(id in FRAMEWORK_PACKAGES)) offenders.push(`${file} -> ${id} (${match[1]})`);
    }
  }
  assert.deepEqual([...new Set(offenders)].sort(), [], "move the string into the shell catalog, or the UI into the package");
});

/** Host tables that place package contributions. A package says where it goes
 *  (settings page `group`/`order`/`icon`, `polyth.descriptor.icon`, a widget's
 *  `panelDefaultRanks`), so these name only the host's own ids. */
const HOST_PLACEMENT_TABLES: ReadonlyArray<{ file: string; start: string }> = [
  { file: "apps/web/src/components/SettingsView.tsx", start: "const HOST_PAGE_PLACEMENT" },
  { file: "apps/web/src/components/SettingsView.tsx", start: "const HOST_PAGE_ICONS" },
  { file: "apps/web/src/railIcons.ts", start: "export const RAIL_ICONS" },
  { file: "apps/web/src/workspacePanel.ts", start: "export function defaultPanelWidgetsFor" },
];

test("host placement tables never name a removable package", () => {
  const leaks: string[] = [];
  for (const { file, start } of HOST_PLACEMENT_TABLES) {
    const source = readFileSync(join(root, file), "utf8");
    const from = source.indexOf(start);
    assert.ok(from >= 0, `${file}: ${start} moved; update HOST_PLACEMENT_TABLES`);
    const body = source.slice(from, source.indexOf("\n}", from) + 2);
    for (const id of removable) {
      // A quoted id (or one of its sub-ids) or a bare object key.
      const pattern = new RegExp(`["'\`]${escape(id)}(?:\\.[\\w-]+)?["'\`]|^\\s+${escape(id)}:`, "m");
      if (pattern.test(body)) leaks.push(`${file} (${start}) -> ${id}`);
    }
  }
  assert.deepEqual(leaks, [], "a package declares its own place; see docs/dev/ui.md §3.4 and widgets.md");
});
