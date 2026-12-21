// A navigator project or chat folder dropped on the composer (or its copied
// link pasted there) is drawn as `@Name` and sent as its token; the transcript
// cuts the same tokens and bare links out of running text for their chips.
import assert from "node:assert/strict";
import { test } from "node:test";
import { folderMentionLink, folderMentionToken, projectMentionToken } from "@polyth/contracts";
import {
  chatMentionSpans, collapseChatMentions, expandChatMentions, isChatMentionRef, placeMentionInsert, sameChatMentionRef,
  type ChatMentionRef,
} from "../src/composer/chatMentionDraft.ts";
import { dragKind, getDragPlace, PLACE_MIME, setDragPlace } from "../src/dnd.ts";
import { chatRuns } from "../src/sessionRefs.ts";

const P = "4e5ec855-28a1-4e3f-b3a3-28b86aa486e8";
const F = "11111111-2222-4333-8444-555555555555";
const CHAT = "9b2f6c1e-7d34-4c58-a1e9-3f0b5d7c2a46";

test("a dropped project or folder is written as @Name and sent as exactly its token", () => {
  const project = placeMentionInsert({ place: "project", projectId: P }, "Polyth [web]");
  assert.equal(project.text, "@Polyth web ", "the label is the token's own sanitised name");
  const folder = placeMentionInsert({ place: "folder", projectId: P, folderId: F }, "Billing");
  const draft = `compare ${project.text}with ${folder.text}please`;
  const refs: ChatMentionRef[] = [project.ref, folder.ref];
  assert.deepEqual(chatMentionSpans(draft, refs).map((span) => draft.slice(span.start, span.end)), ["@Polyth web", "@Billing"]);
  const sent = expandChatMentions(draft, refs);
  assert.equal(sent, `compare ${projectMentionToken(P, "Polyth web")} with ${folderMentionToken(P, F, "Billing")} please`);
  // A recalled prompt shows the names again and remembers the same refs.
  const back = collapseChatMentions(sent);
  assert.equal(back.text, draft);
  assert.equal(back.refs.length, 2);
  assert.ok(back.refs.every((ref, index) => sameChatMentionRef(ref, refs[index]!)));
});

test("a chat token and a place token in one prompt both come back", () => {
  const sent = `[@Tax](polyth://session/${CHAT}) in ${folderMentionToken(P, F, "Billing")}`;
  const back = collapseChatMentions(sent);
  assert.equal(back.text, "@Tax in @Billing");
  assert.deepEqual(back.refs, [{ label: "Tax", sessionId: CHAT }, { label: "Billing", place: "folder", projectId: P, folderId: F }]);
  assert.equal(expandChatMentions(back.text, back.refs), sent);
});

test("a stored draft ref is checked like the others: id-shaped ids, no mixed kinds", () => {
  assert.ok(isChatMentionRef({ label: "A", place: "project", projectId: P }));
  assert.ok(isChatMentionRef({ label: "A", place: "folder", projectId: P, folderId: F }));
  for (const bad of [
    { label: "A", place: "folder", projectId: P },
    { label: "A", place: "project", projectId: "../x" },
    { label: "A", place: "project", projectId: P, folderId: F },
    { label: "A", place: "project", projectId: P, sessionId: CHAT },
    { label: "A", place: "drive", projectId: P },
  ]) assert.equal(isChatMentionRef(bad), false, JSON.stringify(bad));
});

function transfer() {
  const data = new Map<string, string>();
  return { data, setData: (type: string, value: string) => { data.set(type, value); }, getData: (type: string) => data.get(type) ?? "" };
}

test("a folder heading's drag carries the folder, and the composer reads only a well-formed one", () => {
  const dt = transfer();
  setDragPlace(dt, { place: "folder", projectId: P, folderId: F }, "Billing");
  assert.equal(dragKind({ types: [...dt.data.keys()] }), "folder");
  assert.equal(dt.getData("text/plain"), folderMentionLink(P, F), "anywhere else gets the folder's link");
  assert.deepEqual(getDragPlace(dt), { place: "folder", projectId: P, folderId: F, name: "Billing" });
  for (const raw of ["", "{", JSON.stringify({ place: "folder", projectId: P }), JSON.stringify({ place: "project", projectId: "a b" }), "x".repeat(2000)]) {
    assert.equal(getDragPlace({ getData: (type) => (type === PLACE_MIME ? raw : "") }), null, raw.slice(0, 40));
  }
});

test("the transcript cuts project and folder links out of running text, and their ids are no chats", () => {
  const text = `see ${folderMentionLink(P, F)} and ${projectMentionToken(P, "Polyth")}, also ${CHAT}`;
  const runs = chatRuns(text);
  assert.deepEqual(runs.map((run) => run.place?.kind ?? (run.chat ? "chat" : "text")), ["text", "folder", "text", "project", "text", "chat"]);
  assert.equal(runs.map((run) => run.text).join(""), text, "nothing is lost");
  assert.deepEqual(chatRuns("plain words"), [{ text: "plain words" }]);
});
