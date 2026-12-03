// The Space menu (components/spaceMenu.tsx) shared by the chat title's crumb,
// the Sidebar drawer and the phone Navigator: every Space in one flat list,
// another server's marked by the SSH globe, then one row of actions.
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

/** The menu as text: rows by label (and detail), actions by id, a row's
 *  icon-only second action as `id+secondary`. */
const outline = (entries: MenuEntry[]): string[] => entries.map((entry) => {
  if (entry === "separator") return "---";
  if ("heading" in entry) return `# ${entry.heading}`;
  if (entry.id.startsWith("space:")) return `${entry.checked ? "✓ " : ""}${entry.label}${entry.detail ? ` (${entry.detail})` : ""}`;
  return entry.secondary ? `${entry.id}+${entry.secondary.id}` : entry.id;
});

test("one server: its Spaces, then New space… with the gear for Manage spaces on one row", () => {
  const entries = spaceMenuEntries(state({
    spaces: [own("spc_home", "Personal", { isDefault: true }), own("spc_work", "Work")],
    activeSpaceId: "spc_home",
  }));
  assert.deepEqual(outline(entries), ["✓ Personal", "Work", "---", "spaces:new+spaces:manage"]);
});

test("beside another server, one flat list: no server headings, the offline one says so", () => {
  const entries = spaceMenuEntries(state({
    spaces: [own("spc_home", "Personal", { isDefault: true })],
    joined: [there("rmt_a", "Personal", "worker"), there("rmt_b", "Team", "studio", false)],
    serverName: "main",
    activeSpaceId: "rmt_a",
  }));
  assert.deepEqual(outline(entries), [
    "Personal", "✓ Personal", "Team (Offline)", "---", "spaces:new+spaces:manage",
  ]);
  assert.equal(entries.some((entry) => typeof entry === "object" && "heading" in entry), false);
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
