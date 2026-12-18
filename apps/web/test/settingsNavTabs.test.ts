import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() { return store.size; },
  },
});

const {
  readPinnedSettingsPages, resolveSettingsContainers, settingsNavTabFor, settingsPageContainer,
  settingsPageListedIn, settingsPageTab, togglePinnedSettingsPage, writePinnedSettingsPages,
} = await import("../src/settings/navTabs.ts");

test("a package's page lists under Packages unless the package marks it primary", () => {
  assert.equal(settingsPageTab(undefined), "main");
  assert.equal(settingsPageTab({ packageId: "host" }), "main");
  assert.equal(settingsPageTab({ packageId: "git" }), "packages");
  assert.equal(settingsPageTab({ packageId: "permissions", primary: true }), "main");
  // Only the literal flag counts.
  assert.equal(settingsPageTab({ packageId: "git", primary: "yes" }), "packages");
});

test("an installed package cannot claim Main", () => {
  assert.equal(settingsPageTab({ pluginId: "third.party", primary: true }), "packages");
  assert.equal(settingsPageTab({ pluginId: "third.party", packageId: "host", primary: true }), "packages");
});

test("a page joins a host row only by a known name, and lists in Main with it", () => {
  assert.equal(settingsPageContainer({ packageId: "tunnel", partOf: "access" }), "access");
  assert.equal(settingsPageContainer({ packageId: "x", partOf: "billing" }), undefined);
  assert.equal(settingsPageContainer({ pluginId: "third.party", partOf: "tools" }), undefined);
  assert.equal(settingsPageTab({ packageId: "tunnel", partOf: "access" }), "main");
  assert.equal(settingsPageTab({ packageId: "x", partOf: "billing" }), "packages");
  assert.equal(settingsPageTab({ pluginId: "third.party", partOf: "tools" }), "packages");
});

test("a combined row exists while two of its pages are listed; a lone page is ordinary again", () => {
  const page = (id: string, container?: "tools" | "access", extra: object = {}) =>
    ({ id, ...(container ? { container } : {}), ...extra });
  const both = resolveSettingsContainers([page("general"), page("mcp", "tools"), page("skills", "tools"), page("cli", "access")]);
  assert.deepEqual(both.map((entry) => entry.container), [undefined, "tools", "tools", undefined]);
  // A hidden alias or redirect does not keep a combined row alive, and never lists under it.
  const alias = resolveSettingsContainers([
    page("mcp", "tools"),
    page("old-mcp", "tools", { nav: false }),
    page("moved", "tools", { redirect: { pageId: "mcp" } }),
  ]);
  assert.deepEqual(alias.map((entry) => entry.container), [undefined, undefined, undefined]);
});

test("a pinned package page lists in both tabs; nothing else crosses over", () => {
  const git = { id: "git", tab: "packages" as const };
  const general = { id: "general", tab: "main" as const };
  assert.equal(settingsPageListedIn(git, "main", []), false);
  assert.equal(settingsPageListedIn(git, "main", ["git"]), true);
  assert.equal(settingsPageListedIn(git, "packages", ["git"]), true);
  assert.equal(settingsPageListedIn(general, "packages", ["general"]), false);
});

test("the open page brings its own tab forward, and a chosen tab holds while it lists the page", () => {
  const git = { id: "git", tab: "packages" as const };
  const general = { id: "general", tab: "main" as const };
  // Opened from search or a deep link, with no choice or a stale one.
  assert.equal(settingsNavTabFor(git, null, []), "packages");
  assert.equal(settingsNavTabFor(git, "main", []), "packages");
  assert.equal(settingsNavTabFor(general, "packages", []), "main");
  // A pinned page opens in Main by default and stays in the list it was opened from.
  assert.equal(settingsNavTabFor(git, null, ["git"]), "main");
  assert.equal(settingsNavTabFor(git, "packages", ["git"]), "packages");
  assert.equal(settingsNavTabFor(git, "main", ["git"]), "main");
});

test("pins keep their order, survive a reload and ignore a damaged store", () => {
  store.clear();
  assert.deepEqual(readPinnedSettingsPages(), []);
  let pinned = togglePinnedSettingsPage([], "git");
  pinned = togglePinnedSettingsPage(pinned, "memory");
  assert.deepEqual(pinned, ["git", "memory"]);
  writePinnedSettingsPages(pinned);
  assert.deepEqual(readPinnedSettingsPages(), ["git", "memory"]);
  assert.deepEqual(togglePinnedSettingsPage(pinned, "git"), ["memory"]);

  const key = [...store.keys()].find((candidate) => candidate.includes("polyth.settings.pinnedPages"));
  assert.ok(key, "pins are stored under the pinned-pages key");
  store.set(key, JSON.stringify(["git", 7, "", "git", null]));
  assert.deepEqual(readPinnedSettingsPages(), ["git"]);
  store.set(key, "{not json");
  assert.deepEqual(readPinnedSettingsPages(), []);
});

// Main stays short only while few packages claim it, as a page of their own
// (`primary`) or as a sub-row of a host row (`partOf`). This is a budget, not a
// list of names: raise it only for a page the product cannot be set up
// without, and lower it when one leaves.
const PRIMARY_PAGE_BUDGET = 8;

test("the number of package pages that claim Main stays within its budget", () => {
  const root = join(import.meta.dirname, "../../../packages");
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) sources.push(path);
    }
  };
  walk(root);
  let claims = 0;
  for (const path of sources) {
    const text = readFileSync(path, "utf8");
    if (!text.includes("settings.registerPage")) continue;
    claims += text.match(/\bprimary: true\b|\bpartOf: "/g)?.length ?? 0;
  }
  assert.ok(claims > 0, "the scan found the primary pages");
  assert.ok(
    claims <= PRIMARY_PAGE_BUDGET,
    `${claims} package pages claim Main; the budget is ${PRIMARY_PAGE_BUDGET}. A package's settings belong under Packages.`,
  );
});
