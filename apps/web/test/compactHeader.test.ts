import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  COMPACT_SHORTCUTS_SETTINGS_ITEM, compactShortcutFit, compactTitleMin,
} from "../src/compactHeaderFit.ts";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("tablet title keeps a guaranteed, bounded share of the header", () => {
  assert.equal(compactTitleMin(300), 200, "narrow headers still keep a readable title");
  assert.equal(compactTitleMin(768), 384);
  assert.equal(compactTitleMin(1200), 420, "wide headers do not starve the tools");
});

test("tablet shortcuts fill whole slots of the remaining budget, never more", () => {
  const base = { reserved: 52, pitch: 42, moreInline: 40, count: 9 };
  const at = (headerInline: number, titled = true) => compactShortcutFit({
    ...base,
    headerInline,
    titleMin: titled ? compactTitleMin(headerInline) : 0,
  });
  let previous = -1;
  for (let width = 481; width <= 960; width += 1) {
    const fit = at(width);
    assert.ok(fit >= previous, `${width}px: the count never drops as the header widens`);
    assert.ok(fit <= base.count);
    const used = base.reserved + compactTitleMin(width) + base.moreInline + fit * base.pitch;
    assert.ok(used <= width, `${width}px: ${fit} shortcuts overflow the header (${used}px)`);
    previous = fit;
  }
  assert.equal(at(960), 9, "a 960px header fits the owner's nine pinned tools");
  assert.ok(at(600) >= 3 && at(600) < 9, "a narrow header folds the tail into More");
  assert.equal(at(600, false), 9, "without a title the tools may use the free row");
  assert.equal(compactShortcutFit({ ...base, headerInline: 0, titleMin: 0 }), 9, "unmeasured layout renders every pinned tool");
  assert.equal(compactShortcutFit({ ...base, headerInline: 200, titleMin: 200 }), 0, "no negative counts");
});

test("tablet header is drawer, project-captioned title, fitted tools and More", async () => {
  const [header, rail, status, styles] = await Promise.all([
    read("../src/components/Header.tsx"),
    read("../src/components/mobile/MobileNavigationRail.tsx"),
    read("../src/components/DesktopSessionStatus.tsx"),
    read("../src/styles.css"),
  ]);
  assert.doesNotMatch(header, /FolderIcon|header-project-btn/, "no second button that only reopens the drawer");
  assert.match(header, /!\(compact && chatSurface && workspaceMode !== "edit"\) && <div ref=\{occupancy\.leadingRef\} className="header-left-cluster">/,
    "tablet chat keeps the brand and view switch out of the title's way, except in Edit mode");
  // The project caption (none for a lone Personal project: personalRails.test.ts).
  assert.match(header, /caption=\{\[\s*compact \? projectName : undefined,/);
  assert.match(header, /className="header-compact-title"/, "a new chat still names where it is");
  assert.match(status, /desktop-session-status-caption/);
  // Every launchable tool is reachable: overflow, then all other tools, then the editor.
  assert.match(rail, /items\.slice\(visible\.length\)/);
  assert.match(rail, /tr\("header\.compactMoreTools"\)/);
  assert.match(rail, /openSettingsPage\("appearance", \{ itemId: COMPACT_SHORTCUTS_SETTINGS_ITEM \}\)/);
  assert.doesNotMatch(styles, /\.mobile-shortcut-rail\s*\{[^}]*(overflow-x: auto|mask-image)/s,
    "no sideways scroller that hides the first tools behind a fade");
  assert.doesNotMatch(styles, /\.header-chat \.header-trailing-cluster\s*\{[^}]*max-width: 42%/s);
});

test("a touch tablet turns Edit mode on from More and off with Done", async () => {
  const [header, rail, dock, styles] = await Promise.all([
    read("../src/components/Header.tsx"),
    read("../src/components/mobile/MobileNavigationRail.tsx"),
    read("../src/components/ShellDock.tsx"),
    read("../src/styles.css"),
  ]);
  // Tablet chat has no user menu: More carries the same Edit mode switch, at
  // its top, and never a second plain "Edit workspace" tool row.
  assert.match(rail, /id: "edit-workspace",\s*label: tr\("header\.editMode"\),\s*icon: EditIcon,\s*kind: "switch",\s*checked: editing,\s*onSelect: \(\) => setWorkspaceEditing\(!editing\)/);
  assert.match(rail, /id !== "workspace-edit" && !pinned\.has\(id\)/);
  assert.ok(rail.indexOf('id: "edit-workspace"') < rail.indexOf('id: "customize-shortcuts"'), "the switch leads More");
  // Done stands beside the account menu wherever it is, and in tablet chat.
  assert.match(header, /export function EditModeDone\(/);
  assert.match(header, /if \(!editing\) return null;/);
  assert.match(header, /onClick=\{finish\}>\s*\{tr\("common\.done"\)\}/);
  assert.match(header, /\(shell\.account === "bar" \|\| compact\) && <EditModeDone \/>/);
  assert.match(dock, /<EditModeDone iconOnly=\{orientation === "vertical"\} \/>/);
  assert.match(dock, /<ShellColumnAccount orientation="horizontal" \/>/, "the navigator foot is a row: text Done");
  // The header pencils take the bar's control size on touch.
  assert.match(styles, /@media \(min-width: 481px\) and \(any-pointer: coarse\) \{[\s\S]*?\.header \.customize-zone > \.zone-edit-button \{ width: var\(--shell-control-h\); height: var\(--shell-control-h\); \}/);
});

test("every control of a shell bar stands at its one control height", async () => {
  const [styles, layout, glass] = await Promise.all([
    read("../src/styles.css"), read("../src/shellLayout.css"), read("../src/liquidGlassTheme.css"),
  ]);
  const rule = (css: string, selector: string): string => {
    const at = css.indexOf(`${selector} {`);
    assert.ok(at >= 0, `${selector} has a rule`);
    return css.slice(at, css.indexOf("}", at));
  };
  // One token per bar: the desktop bar's small controls, a finger on the
  // tablet bar, the tile of the navigator and of the launcher strip.
  assert.match(styles, /:where\(\.header\) \{ --shell-control-h: var\(--control-h-sm\); \}/);
  assert.match(styles, /\.header\.header-compact \{ --shell-control-h: var\(--tap\); \}/);
  assert.match(rule(styles, ".sidebar"), /--shell-control-h: var\(--rail-project-item\);/);
  assert.match(layout, /\.plugin-strip \{ --shell-control-h: var\(--rail-icon-size-right, var\(--control-h-sm\)\); \}/);
  // Every control there reads it: no size of its own beside the bar's.
  for (const [selector, css] of [
    [".ui-icon-btn.header-drawer-btn", styles],
    [".ui-icon-btn:is(.header-edit-undo, .header-edit-done)", styles],
    [".ui-btn.header-edit-done", styles],
    [":is(.shell-column-account, .rail-account) .header-profile", layout],
  ] as const) assert.match(rule(css, selector), /height: var\(--shell-control-h/, selector);
  assert.match(styles, /\n\.desktop-session-status-trigger \{ width: 100%; height: var\(--shell-control-h\);/);
  assert.match(rule(styles, ".mobile-shortcut-track"), /height: var\(--shell-control-h\);/);
  assert.match(rule(styles, ".header .mobile-shortcut-track > .ui-icon-btn.mobile-shortcut"), /height: 100%;[^}]*aspect-ratio: 1;/);
  assert.match(styles, /\.header-compact \.workspace-mode-switch \{ height: var\(--shell-control-h\); \}/);
  // The tool group's corner is every bar icon's, so a theme reshapes it with them.
  assert.doesNotMatch(rule(styles, ".header .mobile-shortcut-track > .ui-icon-btn.mobile-shortcut"), /border-radius/);
  assert.match(glass, /:is\(\.view-switcher-pill, \.workspace-mode-switch, \.mobile-shortcut-track, \.desktop-session-status-trigger\) \{/);
  // Done's box follows the bar while its reach stays a finger's.
  assert.match(rule(styles, ".ui-btn.header-edit-done::after"), /height: max\(100%, var\(--hit-min\)\);/);
  // The old fixed sizes are gone, not overridden.
  assert.doesNotMatch(styles, /\.header-chat \.header-drawer-btn/);
  assert.doesNotMatch(styles, /\.header-drawer-btn, \.narrow-panel-trigger \{ width: 44px/);
  assert.doesNotMatch(layout, /\.plugin-strip > \.shell-column-account \.header-profile \{/);
});

test("wide top rail shows what was placed, with no implicit More fold", async () => {
  const [header, styles] = await Promise.all([read("../src/components/Header.tsx"), read("../src/styles.css")]);
  assert.doesNotMatch(header, /useTopRailFit|header-rail-overflow|is-folded/);
  assert.doesNotMatch(styles, /\.header-left-cluster \.view-icon:nth-child/, "no width breakpoint hides tools while space is free");
  // Short of room the rail scrolls from the start, and the title keeps 240px.
  assert.match(styles, /\.view-switcher-pill \{[^}]*overflow-x: auto;/);
  assert.match(styles, /\.header:has\(\.desktop-session-status\) \.header-left-cluster \{\s*max-width: max\(0px, calc\(100% - var\(--header-trailing-inline-size, 0px\) - 240px/);
});

test("the pinned tablet tools are editable from Settings and its search", async () => {
  const [pages, registry, view] = await Promise.all([
    read("../src/components/settings/pages.tsx"),
    read("../src/settings/registry.ts"),
    read("../src/components/SettingsView.tsx"),
  ]);
  assert.equal(COMPACT_SHORTCUTS_SETTINGS_ITEM, "appearance.compactShortcuts");
  // A tablet-only block: outside tablet width the editor waits in the closed
  // other-devices group, and a routed target (the bar's own Customize link)
  // opens it (behaviour: settingsOtherDevices.test.ts).
  assert.match(pages, /const tabletBlock: DeviceBlock = \{\s*devices: \["tablet"\],[\s\S]{0,200}?items: \[COMPACT_SHORTCUTS_SETTINGS_ITEM\]/);
  assert.match(pages, /itemId=\{COMPACT_SHORTCUTS_SETTINGS_ITEM\}[\s\S]{0,200}?<CompactShortcutsEditor \/>/);
  assert.match(registry, /id: "appearance\.compactShortcuts", pageId: "appearance"/);
  assert.match(view, /candidate\.dataset\.settingsItem === targetItemId/, "a routed item target scrolls into view");
});
