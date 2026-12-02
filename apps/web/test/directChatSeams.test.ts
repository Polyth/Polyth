// A chat with people belongs to no project: project-scoped work reads no
// session while it is open, and a direct chat offers only the verbs it has.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type { Project, SessionProjection } from "@polyth/contracts";
import { availableRowSwipeActions } from "../src/components/mobile/sessionRowSwipe.ts";
import { sessionDeleteConfirmation, sessionVerbs } from "../src/sessionActions.ts";
import { workspaceSessionId } from "../src/store.ts";
import { sessionTitleOf } from "../src/mobileIsland.ts";
import { refreshTeam, sessionDisplayTitle } from "../src/team.ts";

register("./tsxHooks.mjs", import.meta.url);
const { personChatMenuEntries } = await import("../src/components/team/PersonChatMenu.tsx");

// The account a browser with nothing stored reads as.
const ME = "usr_owner";
const project = (id: string, extra: Partial<Project> = {}): Project => ({ id, name: id, path: `/${id}`, createdAt: 0, ...extra });
const session = (id: string, projectId: string, extra: Partial<SessionProjection> = {}): SessionProjection => ({
  id, projectId, title: id, status: "idle", createdAt: 0, updatedAt: 0, ...extra,
} as SessionProjection);
const direct = session("direct", "people", {
  purpose: "conversation", directPeople: ["u-ann", ME], title: "Me, Ann",
});

test("project-scoped work reads no session while a people chat is open", () => {
  const projectRegistry = {
    status: "ready" as const, requestId: 1, mutationVersion: 0, refreshing: false, refreshError: null,
    projects: [project("first"), project("people", { people: true })],
  };
  const sessions = [session("own", "first"), session("talk", "first", { purpose: "conversation" }), direct];
  const read = (activeSessionId: string | null) =>
    workspaceSessionId({ activeProjectId: "first", activeSessionId, sessions, projectRegistry });
  assert.equal(read("direct"), null);
  assert.equal(read("own"), "own");
  // A conversation of a real project is that project's own.
  assert.equal(read("talk"), "talk");
  // A chat not listed yet is not guessed away.
  assert.equal(read("unlisted"), "unlisted");
  assert.equal(read(null), null);
});

test("a direct chat is never renamed, shared or archived", () => {
  assert.deepEqual(sessionVerbs(direct, true), { rename: false, share: false, archive: false, delete: true });
  assert.deepEqual(sessionVerbs(direct, false), { rename: false, share: false, archive: false, delete: false });
  assert.deepEqual(sessionVerbs({}, true), { rename: true, share: true, archive: true, delete: true });
  assert.deepEqual(sessionVerbs({}, false), { rename: false, share: true, archive: false, delete: false });
  const swipe = { conversation: true, manage: true };
  assert.deepEqual(availableRowSwipeActions(["archive", "mute", "delete"], { ...swipe, direct: true }), ["mute", "delete"]);
  assert.deepEqual(availableRowSwipeActions(["archive", "mute", "delete"], swipe), ["archive", "mute", "delete"]);
});

test("a person's row menu is Mute and, with manage access, Delete", () => {
  const asked: string[] = [];
  const actions = { toggleMute: () => asked.push("mute"), remove: () => asked.push("delete") };
  const ids = (chat: SessionProjection) => personChatMenuEntries(chat, actions)
    .map((entry) => (typeof entry === "object" && "id" in entry ? entry.id : entry));
  assert.deepEqual(ids(direct), ["mute", "delete"]);
  assert.deepEqual(ids({ ...direct, sharing: { access: "collaborate" } as SessionProjection["sharing"] }), ["mute"]);
  const [mute, remove] = personChatMenuEntries({ ...direct, muted: true }, actions);
  assert.ok(typeof mute === "object" && "label" in mute && mute.label === "Unmute conversation");
  assert.ok(typeof remove === "object" && "label" in remove && remove.label === "Delete chat");
});

test("a title reads as stored until the people of a direct chat are known", () => {
  assert.equal(sessionDisplayTitle(session("own", "first", { title: "Fix the build" })), "Fix the build");
  assert.equal(sessionDisplayTitle(direct), "Me, Ann");
  assert.match(sessionDeleteConfirmation(direct).message, /Me, Ann/);
});

test("a direct chat is named after the other person once the people are read", async () => {
  const original = globalThis.fetch;
  const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/spaces")) return answer({ spaces: [{ id: "s", name: "S", role: "member" }], joined: [], activeSpaceId: "s" });
    if (url.endsWith("/members")) return answer([{ userId: ME, name: "Alex Rivera" }, { userId: "u-ann", name: "Olena Koval" }]);
    if (url.endsWith("/api/auth/accounts")) return answer({ currentAccountId: ME, accounts: [] });
    return new Response("{}", { status: 404 });
  };
  try {
    await refreshTeam(true);
    const chat = { ...direct, title: "Alex Rivera, Olena Koval" };
    assert.equal(sessionDisplayTitle(chat), "Olena Koval");
    assert.equal(sessionTitleOf(chat, {}), "Olena Koval");
    const { message } = sessionDeleteConfirmation(chat);
    assert.match(message, /Olena Koval/);
    assert.doesNotMatch(message, /Alex Rivera/);
  } finally {
    globalThis.fetch = original;
  }
});
