// A disabled account stays a member of the Space: Team hides it unless the
// reader asked to see it, nobody can address it, and its old chats keep its
// name.
import test from "node:test";
import assert from "node:assert/strict";
import type { SessionProjection, SpaceMemberDto } from "@polyth/contracts";
import { addressablePeople, conversationPeople } from "../src/conversations.ts";
import { refreshTeam, sessionDisplayTitle, teamListing, teamPerson, type TeamPerson } from "../src/team.ts";

const ME = "usr_owner";
const person = (userId: string, name: string, disabled = false): TeamPerson =>
  ({ userId, name, tone: 0, ...(disabled ? { disabled: true as const } : {}) });
const chat = (id: string, extra: Partial<SessionProjection> = {}): SessionProjection => ({
  id, projectId: "people", title: id, status: "idle", createdAt: 0, updatedAt: 0, purpose: "conversation", ...extra,
} as SessionProjection);

const ann = person("u-ann", "Ann");
const tv = person("u-tv", "Tv", true);
const withAnn = chat("with-ann", { directPeople: [ME, "u-ann"] });
const withTv = chat("with-tv", { directPeople: [ME, "u-tv"] });
const group = chat("group");

test("Team hides a disabled account, and its direct chat with it", () => {
  const listing = teamListing([ann, tv], [withAnn, withTv], "people", ME, false);
  assert.deepEqual(listing.rows.map((row) => row.userId), ["u-ann"]);
  assert.equal(listing.hasRoomChats, false, "a direct chat is its person's row, never a room chat");
});

test("on request Team lists a disabled account as a row of its own", () => {
  const listing = teamListing([ann, tv], [withAnn, withTv, group], "people", ME, true);
  assert.deepEqual(listing.rows.map((row) => [row.userId, row.disabled === true]), [["u-ann", false], ["u-tv", true]]);
  assert.equal(listing.hasRoomChats, true, "a group chat is listed under the people");
});

test("with only a disabled person, Team has nothing to list", () => {
  const listing = teamListing([tv], [withTv], "people", ME, false);
  assert.deepEqual(listing.rows, []);
  assert.equal(listing.hasRoomChats, false);
  // An archived group chat is not listed either.
  assert.equal(teamListing([tv], [{ ...group, status: "archived" }], "people", ME, false).hasRoomChats, false);
});

test("a disabled member keeps a name but can never be addressed", () => {
  const members: SpaceMemberDto[] = [
    { userId: ME, spaceId: "s", role: "owner", createdAt: 0, name: "Me" },
    { userId: "u-tv", spaceId: "s", role: "member", createdAt: 0, name: "Tv", disabled: true },
    { userId: "u-ann", spaceId: "s", role: "member", createdAt: 0, name: "Ann" },
  ];
  const people = conversationPeople(members, [], ME);
  assert.deepEqual(people, [{ userId: "u-ann", name: "Ann" }, { userId: "u-tv", name: "Tv", disabled: true }]);
  assert.deepEqual(addressablePeople(people).map((choice) => choice.userId), ["u-ann"]);
});

test("the people read from the Space carry the flag, and a direct chat still names them", async () => {
  const original = globalThis.fetch;
  const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/spaces")) return answer({ spaces: [{ id: "s", name: "S", role: "member" }], joined: [], activeSpaceId: "s" });
    if (url.endsWith("/members")) return answer([{ userId: ME, name: "Me" }, { userId: "u-tv", name: "Tv", disabled: true }]);
    if (url.endsWith("/api/auth/accounts")) return answer({ currentAccountId: ME, accounts: [] });
    return new Response("{}", { status: 404 });
  };
  try {
    await refreshTeam(true);
    assert.equal(teamPerson("u-tv")?.disabled, true);
    assert.equal(sessionDisplayTitle({ ...withTv, title: "Me, Tv" }), "Tv");
  } finally {
    globalThis.fetch = original;
  }
});
