import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { SpacesStateDto } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import {
  activeSpace,
  getSpacesState,
  loadSpaces,
  switchSpace,
  __setSpacesStateForTest,
} from "../src/spaces.ts";

const source = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");

const dto = (activeSpaceId: string): SpacesStateDto => ({
  user: { id: "usr_owner", name: "Owner", createdAt: 1 },
  spaces: [
    { id: "spc_home", name: "Home", slug: "home", createdAt: 1, updatedAt: 1, isDefault: true, role: "owner", memberCount: 1 },
    { id: "spc_work", name: "Work", slug: "work", createdAt: 2, updatedAt: 2, isDefault: false, role: "owner", memberCount: 1 },
  ],
  activeSpaceId,
  deployment: "local-trusted",
  canCreate: true,
});

test("the client mirrors the server's active Space and never picks one itself", async () => {
  const original = api.spaces;
  api.spaces = async () => dto("spc_work");
  try {
    await loadSpaces();
    const state = getSpacesState();
    assert.equal(state.status, "ready");
    assert.equal(state.activeSpaceId, "spc_work");
    assert.equal(activeSpace(state)?.name, "Work");
    // The list is whatever the server returned — the client does no filtering
    // of its own, because it has no authority to.
    assert.deepEqual(state.spaces.map((s) => s.id), ["spc_home", "spc_work"]);
  } finally {
    api.spaces = original;
  }
});

test("switching is a server call, and a failure leaves the previous Space active", async () => {
  const original = api.activateSpace;
  __setSpacesStateForTest({
    status: "ready",
    spaces: dto("spc_home").spaces,
    activeSpaceId: "spc_home",
    switching: false,
    canCreate: true,
  });

  const asked: string[] = [];
  api.activateSpace = async (id: string) => {
    asked.push(id);
    throw Object.assign(new Error("not allowed"), { code: "not-found" });
  };
  try {
    await switchSpace("spc_work");
    assert.deepEqual(asked, ["spc_work"]);
    assert.equal(getSpacesState().activeSpaceId, "spc_home", "a rejected switch does not move the client");
    assert.equal(getSpacesState().switching, false);

    // Switching to the Space already active is a no-op, not a redundant call.
    await switchSpace("spc_home");
    assert.deepEqual(asked, ["spc_work"]);
  } finally {
    api.activateSpace = original;
  }
});

test("a Space switch reloads the shell instead of patching state in place", () => {
  const spaces = source("../src/spaces.ts");
  // Anything a previous Space put in memory (sessions, drafts, model catalog,
  // package state, the WS subscription) must not survive the switch.
  assert.match(spaces, /window\.location\.assign\("\/"\)/);
  assert.ok(
    !/localStorage/.test(spaces),
    "the active Space is server-side state, never a client-side preference",
  );
});

test("the switcher is the mark in the chat title's capsule, server-driven, and reachable on phones", () => {
  const switcher = source("../src/components/SpaceSwitcher.tsx");
  const header = source("../src/components/Header.tsx");
  const sidebar = source("../src/components/Sidebar.tsx");

  assert.ok(header.includes("mark={<SpaceSwitcher />}"), "the Space's mark sits inside the chat title's capsule");
  assert.ok(header.includes('<SpaceSwitcher placement="lone" />'), "with no chat open the Space is the title");
  // One capsule, one edge: the mark carries no control plate of its own, and
  // names the Space in its tooltip and accessible name instead of beside it.
  assert.match(switcher, /title: "space-crumb space-crumb--mark",/);
  assert.match(switcher, /markOnly \? \{ "aria-label": label, title: hint \}/);
  assert.ok(!/header-left-cluster[\s\S]{0,400}<SpaceSwitcher/.test(header), "no plated switcher beside the brand");
  assert.ok(sidebar.includes('<SpaceSwitcher placement="drawer" />'), "the drawer carries it too");
  // It hides itself in the single-Space installation that most users have
  // (one Space here and none joined on another server).
  assert.match(switcher, /state\.spaces\.length \+ state\.joined\.length < 2/);
  // Menu entries come straight from the server payload — no client filtering
  // — through the one menu the phone Navigator shares.
  assert.match(switcher, /spaceMenuEntries\(state\)/);
  assert.match(source("../src/components/mobile/MobileNavigator.tsx"), /spaceMenuEntries\(spaces,/);
  assert.ok(!switcher.includes("header-brand"), "it does not restyle the brand");
});

test("space crumb and glyph styles use canonical tokens only", () => {
  const styles = source("../src/styles.css");
  const block = styles.slice(styles.indexOf(".space-crumb {"), styles.indexOf(".workspace-customize {"));
  assert.ok(block.length > 0, "the switcher has styles");
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(block), "no hardcoded colors");
  assert.match(block, /var\(--muted\)/);
  // The mark lies over the capsule's leading edge, so the trigger must keep
  // that slot clear in every header mode: the rule sits after the last one
  // that sets the trigger's inline padding.
  // The mark gives back its slot and the row's gap, so the capsule starts under it.
  assert.match(styles, /\.desktop-session-status-row \{[^}]*gap: var\(--space-2\);/);
  assert.match(block, /margin-inline-end: calc\(-1 \* \(var\(--session-title-h\) \+ var\(--space-2\)\)\);/);
  // The mark is a square as tall as the capsule with the glyph in its centre,
  // so it is concentric with the cap; it takes the capsule's corner for its
  // keyboard ring and its wash is that corner inset.
  assert.match(block, /\.space-crumb--mark \{[^}]*align-self: center; justify-content: center;[^}]*inline-size: var\(--session-title-h\); block-size: var\(--session-title-h\);[^}]*padding: 0;[^}]*border-radius: var\(--session-title-radius\);/);
  assert.match(block, /\.space-crumb--mark::before \{[^}]*inset: var\(--space-mark-wash-inset\);[^}]*border-radius: max\(0px, calc\(var\(--session-title-radius\) - var\(--space-mark-wash-inset\)\)\);/);
  assert.match(block, /\.space-crumb--mark:focus-visible \{ outline: 2px solid var\(--focus-ring\); outline-offset: -2px; \}/);
  // The base `button:hover` fill would paint a square plate over the cap.
  assert.match(block, /\.space-crumb--mark:hover:where\(:not\(:disabled\)\) \{ background: none;/);
  // The row hands the mark the capsule's own height and corner: the same
  // values the trigger's rules use, in each header mode and theme.
  // Every rule that sets the trigger's height, in any stylesheet, hands the
  // same height to the row under the same selector, so the mark is a square
  // as tall as the capsule in each layout.
  const parts = (selector: string): string[] => {
    const out: string[] = [];
    let depth = 0;
    let from = 0;
    for (let index = 0; index < selector.length; index += 1) {
      const char = selector[index];
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      else if (char === "," && depth === 0) { out.push(selector.slice(from, index)); from = index + 1; }
    }
    return [...out, selector.slice(from)].map((part) => part.trim().replace(/\s+/g, " "));
  };
  let sized = 0;
  for (const file of readdirSync(new URL("../src/", import.meta.url)).filter((name) => name.endsWith(".css"))) {
    const css = source(`../src/${file}`).replace(/\/\*[^]*?\*\//g, "");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selectors: parts(match[1]!), body: match[2]! }));
    for (const rule of rules) {
      const height = /(?:^|[;\s])height:\s*(var\(--[\w-]+\))/.exec(rule.body)?.[1];
      if (!height) continue;
      for (const selector of rule.selectors) {
        if (!selector.endsWith(".desktop-session-status-trigger")) continue;
        sized += 1;
        const row = selector.replace(/\.desktop-session-status-trigger$/, ".desktop-session-status-row");
        assert.ok(
          rules.some((other) => other.selectors.includes(row) && other.body.includes(`--session-title-h: ${height}`)),
          `${file}: "${row}" sets --session-title-h: ${height}`,
        );
      }
    }
  }
  assert.ok(sized >= 5, `the trigger's height rules were found (${sized})`);
  assert.match(styles, /\.desktop-session-status-row \{ --session-title-h: var\(--control-h\); --session-title-radius: var\(--radius-control\);/);
  assert.match(styles, /\.desktop-session-status-trigger \{[^}]*border-radius: var\(--radius-control\);/);
  const looks = source("../src/shellLooks.css");
  assert.match(looks, /\.desktop-session-status-trigger[^{}]*\{\s*border-radius: var\(--look-control-radius\);\s*\}[^]*?\.desktop-session-status-row \{ --session-title-radius: var\(--look-control-radius\); \}/);
  const glass = source("../src/liquidGlassTheme.css");
  assert.match(glass, /\.desktop-session-status-trigger\) \{\s*border-radius: var\(--lg-radius-capsule\);\s*\}[^]*?\.desktop-session-status-row \{ --session-title-radius: var\(--lg-radius-capsule\); \}/);
  const slot = styles.indexOf(".space-crumb--mark + .desktop-session-status-trigger { padding-inline-start:");
  assert.ok(slot > 0, "the trigger keeps the mark's slot clear");
  const paddings = [...styles.matchAll(/\.desktop-session-status-trigger[^{}]*\{[^}]*padding(?:-inline)?:/g)].map((match) => match.index);
  assert.ok(paddings.length >= 3 && paddings.every((index) => index <= slot), "no later rule takes the slot back");
});

test("a joined Space of another server is listed apart, can be active, and is never one of this server's", async () => {
  const original = api.spaces;
  const { activeJoinedSpace } = await import("../src/spaces.ts");
  const joined = { id: "rmt_0123456789abcdef01234567", name: "Team", role: "member" as const, memberCount: 3, serverLabel: "Studio", connectionId: "conn-1", online: true };
  api.spaces = async () => ({ ...dto(joined.id), joined: [joined] });
  try {
    await loadSpaces();
    const state = getSpacesState();
    assert.deepEqual(state.joined.map((space) => space.id), [joined.id]);
    assert.equal(activeSpace(state), undefined, "this server has no Space with that id");
    assert.equal(activeJoinedSpace(state)?.serverLabel, "Studio");
    // An older server sends no `joined` at all.
    api.spaces = async () => dto("spc_home");
    await loadSpaces();
    assert.deepEqual(getSpacesState().joined, []);
  } finally {
    api.spaces = original;
  }
  const switcher = source("../src/components/SpaceSwitcher.tsx");
  assert.match(switcher, /state\.spaces\.length \+ state\.joined\.length < 2/, "one own Space plus a joined one is a choice");
  const menu = source("../src/components/spaceMenu.tsx");
  assert.ok(!menu.includes('sectionId: "join"'), "joining lives on Settings → Spaces, not in the Space menu");
  assert.match(
    source("../src/components/Header.tsx"),
    /id: "join-server"[^\n]*openSettingsPage\(SPACES_SETTINGS_PAGE, \{ sectionId: "join" \}\)/,
    "the user menu goes straight to the join form",
  );
  assert.match(source("../src/components/settings/SpacesPage.tsx"), /SlotHost slot=\{SPACES_SECTIONS_SLOT\}/, "the page mounts the join form");
});

test("in another server's Space, settings list only the person's own pages, the projects and Polyth Link", async () => {
  const { joinedSpaceSettingsPageVisible } = await import("../src/joinedSpaceSettings.ts");
  for (const page of ["appearance", "chat", "notifications", "projects", "spaces", "tunnel"]) {
    assert.equal(joinedSpaceSettingsPageVisible(true, page), true, page);
  }
  for (const page of ["harnesses", "behavior", "mcp", "packages", "users", "secure-safe", "ssh", "about"]) {
    assert.equal(joinedSpaceSettingsPageVisible(true, page), false, `${page} changes this computer, not the open Space`);
    assert.equal(joinedSpaceSettingsPageVisible(false, page), true, `${page} shows in this server's own Spaces`);
  }
  const view = source("../src/components/SettingsView.tsx");
  assert.match(view, /joinedSpaceSettingsPageVisible\(inJoinedSpace, page\.id\)/);
  assert.match(view, /settings-joined-note/);
});

test("in another server's Space, \"me\" is the person's account there", async () => {
  const { selfInOpenSpace } = await import("../src/spaces.ts");
  const original = api.spaces;
  const joined = { id: "rmt_0123456789abcdef01234567", name: "Team", role: "member" as const, memberCount: 3, serverLabel: "Studio", connectionId: "conn-1", online: true, remoteUserId: "usr_bob_there" };
  try {
    api.spaces = async () => ({ ...dto(joined.id), joined: [joined] });
    await loadSpaces();
    assert.equal(selfInOpenSpace("usr_owner"), "usr_bob_there");
    api.spaces = async () => ({ ...dto("spc_home"), joined: [joined] });
    await loadSpaces();
    assert.equal(selfInOpenSpace("usr_owner"), "usr_owner", "this server's own Spaces keep this server's account");
  } finally {
    api.spaces = original;
  }
});

test("a Space switch forgets the remembered project and chat of the Space being left", () => {
  const spaces = source("../src/spaces.ts");
  const store = source("../src/store.ts");
  assert.match(spaces, /forgetNavigationHints\(\)/);
  assert.match(store, /export function forgetNavigationHints\(\): void \{\n  saveNavigationHint\("polyth\.activeProjectId", ""\);\n  saveNavigationHint\("polyth\.activeSessionId", ""\);/);
});

test("the Space icon dialog hosts the project icon picker inside the scope its grid is styled in", () => {
  const dialog = source("../src/components/settings/SpaceIconDialog.tsx");
  const pickerStyles = source("../src/components/ProjectAppearanceDialog.css");
  // The picker's grid and tiles are styled under the appearance body; a host
  // that leaves it out gets twelve unstyled buttons.
  assert.match(pickerStyles, /\.project-appearance-body \.project-icon-options \{\n  display: grid;/);
  assert.match(dialog, /<div\n\s+className="project-appearance-body"[\s\S]*<ProjectIconPickerField[\s\S]*<\/div>\n\s+<\/Dialog>/);
  // Closing hands focus back to the row's menu button: the menu item that
  // opened the dialog no longer exists.
  assert.match(dialog, /resolveRestoreFocus=\{\(opener\) => opener\n\s+\?\? Array\.from\(document\.querySelectorAll<HTMLElement>\("\[data-space-more\]"\)\)\n\s+\.find\(\(button\) => button\.dataset\.spaceMore === space\.id\)/);
  assert.match(source("../src/components/settings/SpacesPage.tsx"), /data-space-more=\{space\.id\}/);
  // The image cap is checked here, before the server refuses it.
  assert.match(dialog, /if \(next && !isSpaceIcon\(next\)\) \{\n\s+setFailure\(tr\("spaces\.iconTooLarge"\)\);/);
});
