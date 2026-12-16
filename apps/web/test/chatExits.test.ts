// What someone can do about a chat they no longer want in their list: the
// verbs each reader gets, the menu group every chat menu shares, the swipe
// actions, and how the transcript tells a request and a departure.
import test from "node:test";
import assert from "node:assert/strict";
import type { JsonObject, SessionEvent, SessionProjection, SessionSharingView } from "@polyth/contracts";
import { chatExitEntries, chatExitVerbs, chatMuteEntry } from "../src/chatExits.ts";
import { availableRowSwipeActions } from "../src/components/mobile/sessionRowSwipe.ts";
import type { MenuAction, MenuEntry } from "../src/components/ui/Menu.tsx";
import { buildModel } from "../src/reduce.ts";
import { messageMarkdown } from "../src/utils.ts";

const owner = { userId: "u-max", name: "Max" };
const sharing = (extra: Partial<SessionSharingView>): SessionSharingView => ({
  visibility: "restricted", access: "view", shared: true, ...extra,
});
const chat = (extra: Partial<SessionProjection> = {}): SessionProjection => ({
  id: "s1", projectId: "p1", title: "Folder labels", status: "idle", createdAt: 0, updatedAt: 0, ...extra,
} as SessionProjection);

// A chat Max shared with the reader by name, and the reader's own chat they shared.
const named = chat({ sharing: sharing({ owner, named: true, canLeave: true }) });
const spaceWide = chat({ sharing: sharing({ owner, visibility: "space" }) });
const mine = chat({ sharing: sharing({ access: "manage", named: true }) });

const handlers = () => {
  const ran: string[] = [];
  return {
    ran,
    handlers: {
      archive: () => { ran.push("archive"); },
      restore: () => { ran.push("restore"); },
      remove: () => { ran.push("delete"); },
      run: () => { ran.push("run"); },
    },
  };
};
const actions = (entries: readonly MenuEntry[]): MenuAction[] =>
  entries.filter((entry): entry is MenuAction => typeof entry === "object" && "id" in entry);
const ids = (entries: readonly MenuEntry[]): string[] => actions(entries).map((entry) => entry.id);

test("someone a chat was shared with by name may archive it for themselves, leave or ask", () => {
  assert.deepEqual(chatExitVerbs(named, false), {
    archiveChoice: false, archiveForMe: true, restoreForMe: false, leave: true, ask: true, mute: true,
  });
  const { handlers: h } = handlers();
  const entries = chatExitEntries(named, { manage: false, canArchive: false, canDelete: false }, h);
  assert.equal(entries[0], "separator");
  assert.deepEqual(ids(entries), ["archive-me", "leave", "ask"]);
  const ask = actions(entries).find((entry) => entry.id === "ask")!;
  assert.deepEqual(ids(ask.entries ?? []), ["ask-archive", "ask-delete"]);
});

test("a Space-wide chat cannot be left, only archived for oneself or asked about", () => {
  const verbs = chatExitVerbs(spaceWide, false);
  assert.equal(verbs.leave, false);
  assert.equal(verbs.archiveForMe, true);
  assert.equal(verbs.ask, true);
});

test("the owner of a chat others read chooses for everyone or just for them", () => {
  const { handlers: h, ran } = handlers();
  const entries = chatExitEntries(mine, { manage: true, canArchive: true, canDelete: true }, h);
  assert.deepEqual(ids(entries), ["archive", "delete"]);
  const archive = actions(entries).find((entry) => entry.id === "archive")!;
  assert.deepEqual(ids(archive.entries ?? []), ["archive-everyone", "archive-me"]);
  actions(archive.entries ?? []).find((entry) => entry.id === "archive-everyone")!.onSelect();
  actions(archive.entries ?? []).find((entry) => entry.id === "archive-me")!.onSelect();
  assert.deepEqual(ran, ["archive", "run"]);
  // Nobody else reads a private chat: Archive is the plain verb it always was.
  const alone = chatExitEntries(chat(), { manage: true, canArchive: true, canDelete: true }, h);
  assert.deepEqual(ids(alone), ["archive", "delete"]);
  assert.equal(actions(alone)[0]!.entries, undefined);
});

test("a chat archived just for the reader restores for them alone", () => {
  const hidden = chat({ ...named, status: "archived", archivedForMe: true });
  assert.equal(chatExitVerbs(hidden, false).restoreForMe, true);
  const { handlers: h, ran } = handlers();
  const entries = chatExitEntries(hidden, { manage: false, canArchive: false, canDelete: false }, h);
  assert.deepEqual(ids(entries), ["restore", "leave", "ask"]);
  actions(entries)[0]!.onSelect();
  assert.deepEqual(ran, ["run"], "not the managers' restore");
  // Archived for everyone: a member can still leave, and cannot ask any more.
  const archived = chat({ ...named, status: "archived" });
  assert.deepEqual(ids(chatExitEntries(archived, { manage: false, canArchive: false, canDelete: false }, h)), ["leave"]);
});

test("a direct chat and a delegated subagent offer no personal exits", () => {
  const direct = chat({ purpose: "conversation", directPeople: ["u-ann", "u-me"], sharing: sharing({ owner, named: true }) });
  assert.deepEqual(ids(chatExitEntries(direct, { manage: false, canArchive: false, canDelete: false }, handlers().handlers)), []);
  assert.equal(chatExitVerbs(direct, false).mute, true);
  const subagent = chat({ parentId: "parent", sharing: sharing({ owner, inherited: true }) });
  assert.deepEqual(chatExitVerbs(subagent, false), {
    archiveChoice: false, archiveForMe: false, restoreForMe: false, leave: false, ask: false, mute: false,
  });
});

test("Mute is offered on every shared chat, not only conversations", () => {
  const toggle = () => {};
  assert.deepEqual(chatMuteEntry(chat(), toggle), [], "a private chat has nobody to mute");
  const [entry] = actions(chatMuteEntry(named, toggle));
  assert.equal(entry?.label, "Mute chat");
  const [muted] = actions(chatMuteEntry({ ...named, muted: true }, toggle));
  assert.equal(muted?.label, "Unmute chat");
  const [conversation] = actions(chatMuteEntry(chat({ purpose: "conversation" }), toggle));
  assert.equal(conversation?.label, "Mute conversation");
});

test("a phone swipe archives for the reader alone and mutes any shared chat", () => {
  const all = ["archive", "mute", "delete"] as const;
  assert.deepEqual(availableRowSwipeActions(all, { conversation: false, manage: false }), []);
  assert.deepEqual(
    availableRowSwipeActions(all, { conversation: false, manage: false, muteable: true, archiveForMe: true }),
    ["archive", "mute"],
  );
});

function ev(seq: number, type: string, data: JsonObject): SessionEvent {
  return { id: `e${seq}`, sessionId: "s1", seq, time: 1_700_000_000_000 + seq, type, data, v: 1 };
}

test("a request to archive stays on its message, and the answer settles it", () => {
  const bea = { userId: "u-bea", name: "Bea" };
  const asking = ev(1, "person/message", { text: "", author: bea, mentions: [], chatRequest: { action: "archive", approver: owner } });
  const pending = buildModel([asking]).messages[0] as { chatRequest?: unknown };
  assert.deepEqual(pending.chatRequest, { action: "archive", approver: owner });
  const answered = buildModel([asking, ev(2, "person/chat-request-resolved", { messageSeq: 1, outcome: "archived", by: owner })]);
  assert.equal(answered.messages.length, 1, "an answer is no row of its own");
  assert.deepEqual((answered.messages[0] as { chatRequest?: unknown }).chatRequest, { action: "archive", approver: owner, outcome: "archived", by: owner });
  // Malformed requests and answers change nothing.
  const odd = buildModel([
    ev(1, "person/message", { text: "a", mentions: [], chatRequest: { action: "burn", approver: owner } }),
    ev(2, "person/chat-request-resolved", { messageSeq: 1, outcome: "deleted" }),
  ]);
  assert.equal((odd.messages[0] as { chatRequest?: unknown }).chatRequest, undefined);
});

test("someone leaving is one quiet line that copies as a sentence", () => {
  const model = buildModel([
    ev(1, "person/left", { person: { userId: "u-bea", name: "Bea" } }),
    ev(2, "person/left", { person: "nobody" }),
  ]);
  assert.equal(model.messages.length, 1);
  const row = model.messages[0]!;
  assert.equal(row.kind, "notice");
  if (row.kind !== "notice") return;
  assert.equal(row.topic, "person-left");
  assert.equal(messageMarkdown(row), "Bea left the chat");
});
