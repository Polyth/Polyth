// The Space helpers (components/spaceMenu.tsx) the navigator's Space zones,
// Settings → Spaces and the chat title's mark share: what a Space is called,
// where it lives, and the glyph it draws.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type { JoinedSpaceDto, SpaceSummaryDto } from "@polyth/contracts";

register("./tsxHooks.mjs", import.meta.url);
const {
  isJoinedSpace,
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

test("a joined Space is called what the person calls it; its server is named only when the name does not", () => {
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
});

test("a Space on another server is told apart by where it lives, not by its name", () => {
  assert.equal(isJoinedSpace(there("rmt_a", "Personal", "worker")), true);
  assert.equal(isJoinedSpace(own("spc_home", "Personal")), false);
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
