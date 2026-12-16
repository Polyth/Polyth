import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chatMentionInsert, chatMentionKeyEdit, chatMentionSpans, collapseChatMentions, expandChatMentions, folderMentionInsert,
  isChatMentionRef, liveChatMentions, mentionKeyEdit, pastedHostPath,
} from "../src/composer/chatMentionDraft.ts";
import { mirrorLines } from "../src/components/input/quoteMirror.ts";
import { chatMentionOptions } from "../src/composer/discovery.ts";
import { loadChatMentions, saveChatMentions } from "../src/drafts.ts";
import { loadScopedDraftRecord, recordLocalDraftEdit } from "../src/draftRecord.ts";
import { setClientReliabilityContext, setClientReliabilityProject } from "../src/reliabilityContext.ts";
import { setActiveBrowserAccount } from "../src/accountStorage.ts";

const ID = "4e5ec855-28a1-4e3f-b3a3-28b86aa486e8";
const TOKEN = `[@Tax rounding bug](polyth://session/${ID})`;

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}
function withDraftStorage(run: (storage: MemoryStorage) => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    setClientReliabilityContext({ connectionScope: "chat-mention-draft", spaceId: "default" });
    setClientReliabilityProject("p");
    setActiveBrowserAccount("usr_chat-mention-draft");
    run(storage);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}

test("picking a chat inserts @Title, not the link token", () => {
  const [option] = chatMentionOptions([{ sessionId: ID, title: "Tax rounding bug", updatedAt: 1 } as never], "tax");
  assert.equal(option!.value, "@Tax rounding bug ");
  assert.deepEqual(chatMentionInsert(ID, "Tax [rounding] bug").ref, { label: "Tax rounding bug", sessionId: ID }, "label uses the token's own sanitizing");
});

test("a draft reloaded from storage still sends the link token", () => withDraftStorage(() => {
  recordLocalDraftEdit("s", "Follow up on @Tax rounding bug please");
  saveChatMentions("s", [{ label: "Tax rounding bug", sessionId: ID }]);
  // A reload reads the record back from storage.
  const record = loadScopedDraftRecord("s");
  assert.equal(record.text, "Follow up on @Tax rounding bug please");
  assert.equal(expandChatMentions(record.text, loadChatMentions("s")), `Follow up on ${TOKEN} please`);
}));

test("a draft written before chatMentions existed keeps working", () => withDraftStorage(() => {
  recordLocalDraftEdit("old", `Old ${TOKEN} draft`);
  assert.deepEqual(loadChatMentions("old"), []);
  assert.equal(expandChatMentions(loadScopedDraftRecord("old").text, []), `Old ${TOKEN} draft`);
}));

test("an edited-away label sends plain text and is pruned", () => {
  const refs = [{ label: "Tax rounding bug", sessionId: ID }];
  assert.equal(expandChatMentions("Follow up on @Tax rounding b please", refs), "Follow up on @Tax rounding b please");
  assert.equal(expandChatMentions("see @Tax rounding bugs", refs), "see @Tax rounding bugs", "a longer word is not the label");
  assert.deepEqual(liveChatMentions("Follow up on @Tax rounding b", refs), []);
  assert.deepEqual(liveChatMentions("@Tax rounding bug.", refs), refs);
});

test("each ref takes the first unused occurrence; extra plain mentions stay plain", () => {
  const refs = [{ label: "A", sessionId: "id-1" }];
  assert.equal(expandChatMentions("@A and @A", refs), "[@A](polyth://session/id-1) and @A");
  const two = [{ label: "A", sessionId: "id-1" }, { label: "A", sessionId: "id-2" }];
  assert.equal(expandChatMentions("@A and @A", two), "[@A](polyth://session/id-1) and [@A](polyth://session/id-2)");
  assert.equal(expandChatMentions(`${TOKEN} @A`, refs), `${TOKEN} [@A](polyth://session/id-1)`, "an existing token is left alone");
});

test("recall round-trips: token → @Title + ref → the same token", () => {
  const sent = `Follow up on ${TOKEN} and keep the rate`;
  const shown = collapseChatMentions(sent);
  assert.equal(shown.text, "Follow up on @Tax rounding bug and keep the rate");
  assert.deepEqual(shown.refs, [{ label: "Tax rounding bug", sessionId: ID }]);
  assert.equal(expandChatMentions(shown.text, shown.refs), sent);
});

test("collapse is linear on unterminated openers (CodeQL js/polynomial-redos #155)", () => {
  const started = performance.now();
  assert.equal(collapseChatMentions("[@\\".repeat(50_000)).refs.length, 0);
  assert.equal(collapseChatMentions("[@](polyth://session/!".repeat(10_000)).refs.length, 0);
  assert.ok(performance.now() - started < 1_000);
  const longest = expandChatMentions("@" + "x".repeat(80), [{ label: "x".repeat(80), sessionId: "id-1" }]);
  assert.deepEqual(collapseChatMentions(longest).refs, [{ label: "x".repeat(80), sessionId: "id-1" }]);
});

test("a dropped folder shows as @Name and sends its absolute path", () => {
  const folder = folderMentionInsert("/Users/me/Documents/My Personal/");
  assert.deepEqual(folder, { text: "@My Personal ", ref: { label: "My Personal", path: "/Users/me/Documents/My Personal/" } });
  const chat = chatMentionInsert(ID, "Tax rounding bug");
  const text = `Compare ${folder.text}with ${chat.text}and /tmp`;
  assert.equal(expandChatMentions(text, [folder.ref, chat.ref]), `Compare "/Users/me/Documents/My Personal/" with ${TOKEN} and /tmp`);
  assert.equal(expandChatMentions("@plain", [folderMentionInsert("/srv/plain").ref]), "/srv/plain", "no whitespace, no quotes");
  // Edited away, the name sends as written and the ref drops.
  assert.equal(expandChatMentions("Compare @My Persona", [folder.ref]), "Compare @My Persona");
  assert.deepEqual(liveChatMentions("Compare @My Persona", [folder.ref]), []);
  // The field draws the folder's `@` as a folder mark, a chat's as a mention.
  const spans = chatMentionSpans(text, [folder.ref, chat.ref]).map(({ start, end, ref }) => ({ start, end, folder: ref.path !== undefined }));
  assert.deepEqual(mirrorLines(text, spans)[0]?.marks, [
    { from: 8, to: 20, folder: true },
    { from: 26, to: 43 },
  ]);
});

test("a pasted host path is recognised alone, and a file shows as @name.ext with a file mark", () => {
  assert.equal(pastedHostPath("/Users/me/Downloads/stage/met-mlcs-oh-sxb1.yml"), "/Users/me/Downloads/stage/met-mlcs-oh-sxb1.yml");
  assert.equal(pastedHostPath("  '/Users/me/My Docs/a b.txt'\n"), "/Users/me/My Docs/a b.txt", "quotes and edge whitespace drop");
  assert.equal(pastedHostPath("~/notes.md"), "~/notes.md");
  for (const prose of ["/compact", "/compact now", "//x/y", "~/", "see /Users/me/a.txt", "/a/b\n/c/d", ""]) {
    assert.equal(pastedHostPath(prose), null, prose);
  }
  const file = folderMentionInsert("/Users/me/Downloads/met-mlcs-oh-sxb1.yml", "file");
  assert.deepEqual(file, { text: "@met-mlcs-oh-sxb1.yml ", ref: { label: "met-mlcs-oh-sxb1.yml", path: "/Users/me/Downloads/met-mlcs-oh-sxb1.yml", kind: "file" } });
  assert.ok(isChatMentionRef(file.ref));
  assert.equal(isChatMentionRef({ label: "x", path: "/a/b", kind: "socket" }), false);
  const text = `Fix ${file.text}please`;
  assert.equal(expandChatMentions(text, [file.ref]), "Fix /Users/me/Downloads/met-mlcs-oh-sxb1.yml please");
  assert.deepEqual(mirrorLines(text, [{ start: 4, end: 25, file: true }])[0]?.marks, [{ from: 4, to: 25, file: true }]);
});

test("a draft keeps a dropped folder's path across a reload and refuses malformed folder refs", () => withDraftStorage((storage) => {
  const folder = folderMentionInsert("/Users/me/Personal");
  recordLocalDraftEdit("s1", `Look at ${folder.text}`);
  saveChatMentions("s1", [folder.ref]);
  assert.deepEqual(loadChatMentions("s1"), [folder.ref]);
  const key = [...storage.values.keys()].find((name) => storage.values.get(name)?.includes("/Users/me/Personal"))!;
  const record = JSON.parse(storage.values.get(key)!);
  record.chatMentions.push({ label: "x", path: "" }, { label: "y", path: "/a\nb" }, { label: "z", path: "/a", sessionId: ID });
  storage.values.set(key, JSON.stringify(record));
  assert.deepEqual(loadScopedDraftRecord("s1").chatMentions, [folder.ref]);
}));

test("a mention is one object to Backspace, Delete and the arrow keys", () => {
  const refs = [{ label: "Tax rounding bug", sessionId: ID }];
  const text = "look at @Tax rounding bug, and more";
  const start = text.indexOf("@");
  const end = start + "@Tax rounding bug".length;
  const key = (caret: number, k: "Backspace" | "Delete" | "ArrowLeft" | "ArrowRight") =>
    chatMentionKeyEdit(text, refs, { start: caret, end: caret }, k);
  // Backspace at the right edge (or anywhere inside) removes the whole pill.
  assert.deepEqual(key(end, "Backspace"), { kind: "delete", from: start, to: end });
  assert.deepEqual(key(start + 4, "Backspace"), { kind: "delete", from: start, to: end });
  assert.equal(key(start, "Backspace"), null, "one letter before the pill is just a letter");
  // Delete at the left edge (or inside) does the same; after it, ordinary text.
  assert.deepEqual(key(start, "Delete"), { kind: "delete", from: start, to: end });
  assert.deepEqual(key(start + 2, "Delete"), { kind: "delete", from: start, to: end });
  assert.equal(key(end, "Delete"), null);
  // The arrows step over it rather than through its letters.
  assert.deepEqual(key(end, "ArrowLeft"), { kind: "move", caret: start });
  assert.deepEqual(key(start, "ArrowRight"), { kind: "move", caret: end });
  assert.equal(key(start, "ArrowLeft"), null);
  assert.equal(key(end, "ArrowRight"), null);
  // A selection deletes as usual; a mention between two spaces takes one with it.
  assert.equal(chatMentionKeyEdit(text, refs, { start, end: end - 1 }, "Backspace"), null);
  assert.equal(key(end + 1, "Backspace"), null, "a space after the pill is just a space");
  const tight = "a @A b";
  assert.deepEqual(chatMentionKeyEdit(tight, [{ label: "A", sessionId: ID }], { start: 4, end: 4 }, "Backspace"), { kind: "delete", from: 2, to: 5 });
  // A folder rides the same spans.
  const folder = "see @Docs here";
  assert.deepEqual(
    mentionKeyEdit(folder, [{ start: 4, end: 9 }], { start: 9, end: 9 }, "Backspace"),
    { kind: "delete", from: 4, to: 10 },
  );
});
