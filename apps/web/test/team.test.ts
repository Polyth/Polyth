// Team: who a direct chat is with, which chat stands for a person, where the
// navigator stays while a project-less chat is open, and the recipients of a
// chat not yet started.
import test from "node:test";
import assert from "node:assert/strict";
import type { Project, SessionProjection } from "@polyth/contracts";
import {
  clearNewChatPeople,
  directChatsByPerson,
  directChatTitle,
  directPartner,
  firstNameOf,
  homeProjectFor,
  isPeopleRoom,
  newChatPeopleNow,
  peopleRoomOf,
  setNewChatPeople,
  toggleNewChatPerson,
  watchTeam,
  workingChatOf,
} from "../src/team.ts";
import { activateProject, activateSession, beginProjectListRequest, publishProjectList } from "../src/store.ts";

const project = (id: string, extra: Partial<Project> = {}): Project => ({ id, name: id, path: `/${id}`, createdAt: 0, ...extra });
const session = (id: string, extra: Partial<SessionProjection> = {}): SessionProjection => ({
  id, projectId: "people", title: id, status: "idle", createdAt: 0, updatedAt: 0, ...extra,
} as SessionProjection);

const personal = project("mine", { personal: true });
const first = project("first");
const second = project("second");
const privateRoom = project("only-me", { parentProjectId: "first" });
const people = project("people", { people: true });

test("the people room is found by its flag", () => {
  assert.equal(peopleRoomOf([first, people])?.id, "people");
  assert.equal(peopleRoomOf([first, privateRoom]), undefined);
  assert.equal(isPeopleRoom(people), true);
  assert.equal(isPeopleRoom(first), false);
  assert.equal(isPeopleRoom(undefined), false);
});

test("a direct chat reads as the other person, only for one of the two", () => {
  const chat = session("d", { directPeople: ["u-ann", "u-me"] });
  assert.equal(directPartner(chat, "u-me"), "u-ann");
  assert.equal(directPartner(chat, "u-ann"), "u-me");
  assert.equal(directPartner(chat, "u-other"), undefined);
  assert.equal(directPartner(chat, ""), undefined);
  assert.equal(directPartner(session("group"), "u-me"), undefined);
  assert.equal(directPartner(undefined, "u-me"), undefined);

  const known = [{ userId: "u-ann", name: "Ann Lee", tone: 1 }];
  assert.equal(directChatTitle(chat, "u-me", known), "Ann Lee");
  assert.equal(directChatTitle(chat, "u-me", []), undefined);
  assert.equal(directChatTitle(session("group"), "u-me", known), undefined);
  assert.equal(firstNameOf("  Ann Lee "), "Ann");
});

test("one direct chat per person, from the people room, an active one before an archived one", () => {
  const archived = session("old", { directPeople: ["u-ann", "u-me"], status: "archived" });
  const active = session("live", { directPeople: ["u-ann", "u-me"] });
  const bob = session("bob", { directPeople: ["u-bob", "u-me"], status: "archived" });
  const foreign = session("elsewhere", { projectId: "first", directPeople: ["u-cat", "u-me"] });
  const group = session("group");

  for (const list of [[archived, active, bob, foreign, group], [active, archived, bob, foreign, group]]) {
    const chats = directChatsByPerson(list, "people", "u-me");
    assert.deepEqual(
      [...chats].map(([userId, row]) => [userId, row.id]).sort(),
      [["u-ann", "live"], ["u-bob", "bob"]],
    );
  }
  assert.equal(directChatsByPerson([active], undefined, "u-me").size, 0);
  assert.equal(directChatsByPerson([active], "people", "").size, 0);
});

test("a person's working chat is their latest running one the reader can see", () => {
  const owned = (id: string, userId: string, extra: Partial<SessionProjection>) =>
    session(id, { sharing: { owner: { userId } } as SessionProjection["sharing"], ...extra });
  const list = [
    owned("older", "u-ann", { status: "working", updatedAt: 1 }),
    owned("newer", "u-ann", { status: "working", updatedAt: 5 }),
    owned("idle", "u-ann", { status: "idle", updatedAt: 9 }),
    owned("theirs", "u-bob", { status: "working", updatedAt: 20 }),
    session("unowned", { status: "working", updatedAt: 30 }),
  ];
  assert.equal(workingChatOf(list, "u-ann")?.id, "newer");
  assert.equal(workingChatOf(list, "u-cat"), undefined);
});

test("the people room stands for a real project, never for itself or a private room", () => {
  const all = [people, privateRoom, personal, first, second];
  assert.equal(homeProjectFor(all, "second"), "second");
  assert.equal(homeProjectFor(all, "only-me"), "only-me");
  assert.equal(homeProjectFor(all, null), null);
  // Nothing remembered yet: a shared project before the personal one.
  assert.equal(homeProjectFor(all, "people"), "first");
  assert.equal(homeProjectFor([people, personal], "people"), "mine");
  assert.equal(homeProjectFor([people], "people"), "people");
});

test("recipients keep pick order, drop duplicates and blanks, and toggle", () => {
  clearNewChatPeople();
  setNewChatPeople(["u-bob", "u-ann", "u-bob", ""]);
  assert.deepEqual(newChatPeopleNow(), ["u-bob", "u-ann"]);
  const same = newChatPeopleNow();
  setNewChatPeople(["u-bob", "u-ann"]);
  assert.equal(newChatPeopleNow(), same, "an unchanged list keeps its identity");
  toggleNewChatPerson("u-bob");
  assert.deepEqual(newChatPeopleNow(), ["u-ann"]);
  toggleNewChatPerson("u-cat");
  toggleNewChatPerson("u-cat");
  toggleNewChatPerson("u-bob");
  assert.deepEqual(newChatPeopleNow(), ["u-ann", "u-bob"]);
  clearNewChatPeople();
  assert.deepEqual(newChatPeopleNow(), []);
});

// Last: these move the shared store and the remembered home project.
test("a chat in the people room keeps the project the person came from", () => {
  const all = [people, first, second];
  publishProjectList(beginProjectListRequest(), all);
  watchTeam();
  activateProject("second");
  activateProject("people");
  assert.equal(homeProjectFor(all, "people"), "second");
  // The remembered project is gone: fall back to one that is listed.
  assert.equal(homeProjectFor([people, first], "people"), "first");
});

test("opening any chat ends the unsent chat's recipients", () => {
  watchTeam();
  activateSession(null);
  setNewChatPeople(["u-ann"]);
  assert.deepEqual(newChatPeopleNow(), ["u-ann"]);
  activateSession("some-chat");
  assert.deepEqual(newChatPeopleNow(), []);
});
