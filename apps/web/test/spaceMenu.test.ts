// The Space menu (components/spaceMenu.tsx) shared by the chat title's mark,
// the Sidebar drawer and the phone Navigator: every Space in one flat list of
// one-line rows, another server's ending with its note and globe, then one
// row of actions.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type { JoinedSpaceDto, SpaceSummaryDto } from "@polyth/contracts";
import { __setSpacesStateForTest, getSpacesState, type SpacesState } from "../src/spaces.ts";
import { registerSlot } from "../src/slots.ts";
import type { MenuEntry } from "../src/components/ui/index.ts";

register("./tsxHooks.mjs", import.meta.url);
const {
  SPACES_SECTIONS_SLOT,
  isJoinedSpace,
  spaceMenuEntries,
  spaceName,
  spaceRemoteNote,
  spaceServerNote,
} = await import("../src/components/spaceMenu.tsx");

const own = (id: string, name: string, extra: Partial<SpaceSummaryDto> = {}): SpaceSummaryDto => ({
  id, name, slug: id, createdAt: 1, updatedAt: 1, isDefault: false, role: "owner", memberCount: 1, ...extra,
});
const there = (id: string, name: string, server: string, online = true): JoinedSpaceDto => ({
  id, name, role: "member", memberCount: 2, serverLabel: server, connectionId: `conn-${server}`, online,
});

const state = (patch: Partial<SpacesState>): SpacesState => {
  __setSpacesStateForTest({
    status: "ready", spaces: [], joined: [], serverName: null, activeSpaceId: null, switching: false, canCreate: true,
    ...patch,
  });
  return getSpacesState();
};

/** The menu as text: rows by label (`@` when the row ends with another
 *  server's note), actions by id, a row's icon-only second action as
 *  `id+secondary`. */
const outline = (entries: MenuEntry[]): string[] => entries.map((entry) => {
  if (entry === "separator") return "---";
  if ("heading" in entry) return `# ${entry.heading}`;
  if (entry.id.startsWith("space:")) return `${entry.checked ? "✓ " : ""}${entry.label}${entry.trailing ? " @" : ""}`;
  return entry.secondary ? `${entry.id}+${entry.secondary.id}` : entry.id;
});

test("one server: its Spaces, then New space… with the gear for Manage spaces on one row", () => {
  const entries = spaceMenuEntries(state({
    spaces: [own("spc_home", "Personal", { isDefault: true }), own("spc_work", "Work")],
    activeSpaceId: "spc_home",
  }));
  assert.deepEqual(outline(entries), ["✓ Personal", "Work", "---", "spaces:new+spaces:manage"]);
});

test("beside another server, one flat list of one-line rows: no server headings, no second line", () => {
  const entries = spaceMenuEntries(state({
    spaces: [own("spc_home", "Personal", { isDefault: true })],
    joined: [there("rmt_a", "Personal", "worker"), there("rmt_b", "Team", "studio", false)],
    serverName: "main",
    activeSpaceId: "rmt_a",
  }));
  assert.deepEqual(outline(entries), [
    "Personal", "✓ Personal @", "Team @", "---", "spaces:new+spaces:manage",
  ]);
  assert.equal(entries.some((entry) => typeof entry === "object" && "heading" in entry), false);
  assert.equal(entries.some((entry) => typeof entry === "object" && "detail" in entry && entry.detail), false);
});

test("a joined Space is called what the person calls it; its row names the server only when the name does not", () => {
  // The server shares one Space: it goes by the name the person gave the server.
  const single = { ...there("rmt_a", "Personal", "worker"), displayName: "worker" };
  assert.equal(spaceName(single), "worker");
  assert.equal(spaceServerNote(single), null);
  assert.equal(spaceRemoteNote(single), "");
  // A server that shares several keeps their names and says which server.
  const shared = { ...there("rmt_b", "Design", "Acme"), displayName: "Design" };
  assert.equal(spaceName(shared), "Design");
  assert.equal(spaceRemoteNote(shared), "Acme");
  // The person's own label wins, and an unreachable Space says so.
  const labelled = { ...there("rmt_c", "Personal", "worker", false), displayName: "Lab", label: "Lab" };
  assert.equal(spaceName(labelled), "Lab");
  assert.equal(spaceRemoteNote(labelled), "worker · Offline");
  // A server that predates `displayName` leaves the other server's name.
  assert.equal(spaceName(there("rmt_d", "Team", "studio")), "Team");
  assert.equal(spaceName(own("spc_home", "Personal")), "Personal");
  assert.equal(spaceServerNote(own("spc_home", "Personal")), null);

  const entries = spaceMenuEntries(state({
    spaces: [own("spc_home", "Personal", { isDefault: true })],
    joined: [single, shared],
    activeSpaceId: "spc_home",
  }));
  assert.deepEqual(outline(entries).slice(0, 3), ["✓ Personal", "worker @", "Design @"]);
});

test("a Space on another server is told apart by where it lives, not by its name", () => {
  assert.equal(isJoinedSpace(there("rmt_a", "Personal", "worker")), true);
  assert.equal(isJoinedSpace(own("spc_home", "Personal")), false);
});

test("without the right to create, the gear becomes Manage spaces…; joining lives on Settings → Spaces; extras close the list", () => {
  const base = { spaces: [own("spc_home", "Personal"), own("spc_work", "Work")], activeSpaceId: "spc_home" };
  assert.deepEqual(outline(spaceMenuEntries(state({ ...base, canCreate: false }))).slice(-2), ["---", "spaces:manage"]);

  const off = registerSlot(SPACES_SECTIONS_SLOT, "test.joined-servers", () => null, 0, { joinsServers: true }, "test");
  try {
    const extra: MenuEntry = { id: "server", label: "Switch server", onSelect: () => {} };
    assert.deepEqual(outline(spaceMenuEntries(state(base), [extra])).slice(-2), ["spaces:new+spaces:manage", "server"]);
  } finally {
    off();
  }
});

test("a Space draws its own icon in place of the monogram, and only one that is safe to draw", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const { SpaceGlyph, spaceIcon } = await import("../src/components/spaceMenu.tsx");
  const svg = (body: string) => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${body}</svg>`).toString("base64")}`;
  const draw = (space: SpaceSummaryDto | JoinedSpaceDto) => renderToStaticMarkup(createElement(SpaceGlyph, { space, bare: true }));

  // No icon: the outlined monogram of the name the person sees.
  assert.match(draw(own("a", "Personal")), /class="space-mark"[^>]*><svg class="space-mark-letter"><text[^>]*>P</);

  // A glyph or emoji is drawn as text, in the Space's colour when it has one.
  const emoji = draw(own("a", "Personal", { icon: "🚀", color: "#3388ff" }));
  assert.match(emoji, /class="space-icon" style="color:#3388ff"><span aria-hidden="true">🚀<\/span>/);
  assert.doesNotMatch(emoji, /space-mark/);

  // A raster image is an <img>; nothing but a data: URL ever reaches `src`.
  const png = `data:image/png;base64,${Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64")}`;
  assert.match(draw(own("a", "Personal", { icon: png })), /class="space-icon"><img src="data:image\/png;base64,/);

  // Safe art passes; anything else falls back to the monogram: an SVG with
  // script or an outside reference, an image over the cap, a URL, a colour
  // that is not a colour.
  assert.equal(spaceIcon(own("a", "A", { icon: svg("<path d='M0 0h24v24H0z'/>") })).startsWith("data:image/svg+xml"), true);
  assert.equal(spaceIcon(own("a", "A", { icon: "/assets/project-icons/user.svg" })), "/assets/project-icons/user.svg");
  for (const icon of [
    svg("<script>alert(1)</script>"),
    svg("<image href='https://example.test/x.png'/>"),
    svg("<rect onload='x()'/>"),
    `data:image/png;base64,${Buffer.alloc(64 * 1024 + 1).toString("base64")}`,
    "https://example.test/icon.png",
    "data:text/html;base64,PGI+",
    "seventeen chars!!",
  ]) {
    const joined = { ...there("j", "Design", "Acme"), icon };
    assert.equal(spaceIcon(joined), "", icon.slice(0, 40));
    assert.match(draw(joined), /class="space-mark"[^>]*><svg class="space-mark-letter"><text[^>]*>D</);
  }
  const tinted = draw(own("a", "Personal", { color: "red;background:url(x)" }));
  assert.doesNotMatch(tinted, /style=/);
});
