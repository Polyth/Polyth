// A pasted chat id becomes a chat mention (composer/sessionPaste.ts): only a
// paste that IS references is rewritten, only where the draft reads as prose,
// and what the composer writes is exactly what the send turns into link tokens.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatMentionSpans, expandChatMentions } from "../src/composer/chatMentionDraft.ts";
import {
  draftChatReferences, droppedChatInsert, linkChatReferences, pasteLandsInProse, pastedChatReferences, swappableChatReferences,
  type PasteChat,
} from "../src/composer/sessionPaste.ts";
import { dragKind, getDragSession, PATH_MIME, SESSION_MIME, SESSION_MOVE_MIME } from "../src/dnd.ts";

const TAX = "4e5ec855-28a1-4e3f-b3a3-28b86aa486e8";
const BILL = "9b2f6c1e-7d34-4c58-a1e9-3f0b5d7c2a46";
const NONE = "11111111-2222-4333-8444-555555555555";
const chats: Record<string, PasteChat> = {
  [TAX]: { sessionId: TAX, title: "Tax rounding bug" },
  [BILL]: { sessionId: BILL, title: "Billing [export]" },
};
const lookup = (id: string): PasteChat | undefined => chats[id];
const ids = (text: string) => pastedChatReferences(text)?.map((ref) => ref.id) ?? null;

test("a paste that is only chat references is recognised in every form an id travels in", () => {
  assert.deepEqual(ids(TAX), [TAX]);
  assert.deepEqual(ids(`  ${TAX.toUpperCase()}\n`), [TAX], "copied with a line break, in capitals");
  assert.deepEqual(ids(`polyth://session/${TAX}`), [TAX]);
  assert.deepEqual(ids(`[@Old label](polyth://session/${TAX})`), [TAX]);
  assert.deepEqual(ids(`${TAX}, ${BILL}\n${NONE}`), [TAX, BILL, NONE], "several, by comma or line");
  // The address bar of a chat, on whichever host the server answers.
  assert.deepEqual(ids(`https://polyth.example/p/${BILL}/s/${TAX}`), [TAX], "the project's id in the address is not the chat");
  assert.deepEqual(ids(`http://127.0.0.1:4400/?session=${TAX}`), [TAX]);
  // The same chat as a scheme link, and behind a base path a proxy adds.
  assert.deepEqual(ids(`polyth://open/p/${BILL}/s/${TAX}`), [TAX]);
  assert.deepEqual(ids(`polyth://open?session=${TAX}`), [TAX]);
  assert.deepEqual(ids(`https://polyth.example/base/p/${BILL}/s/${TAX}/`), [TAX], "a base path and a trailing slash");
});

test("anything that reads as a document is pasted as written", () => {
  for (const text of [
    "",
    "just words",
    `see ${TAX} for details`,
    `Session: ${TAX}`,
    `2026-11-30 ERROR turn failed session=${TAX}`,
    `/data/worktrees/${TAX}/src/a.ts`,
    `${TAX}.jsonl`,
    `https://example.com/item/${TAX}`,
    `https://polyth.example/p/${TAX}`,
    `https://polyth.example/p/prj_1/s/${TAX}.`,
    `{"sessionId":"${TAX}"}`,
    Array.from({ length: 9 }, () => TAX).join(" "),
    `${TAX} ${"x".repeat(5000)}`,
  ]) assert.equal(pastedChatReferences(text), null, text.slice(0, 60));
});

test("the paste is written as @Title and the send turns exactly that into the link token", () => {
  const pasted = `${TAX}, ${NONE} ${BILL}`;
  const linked = linkChatReferences(pasted, pastedChatReferences(pasted)!, lookup);
  assert.equal(linked.text, `@Tax rounding bug, ${NONE} @Billing export `, "the label is the token's own sanitised title, with room for the next word");
  assert.deepEqual(linked.refs, [{ label: "Tax rounding bug", sessionId: TAX }, { label: "Billing export", sessionId: BILL }]);
  assert.deepEqual(linked.unresolved, [NONE]);
  assert.equal(
    expandChatMentions(linked.text, linked.refs),
    `[@Tax rounding bug](polyth://session/${TAX}), ${NONE} [@Billing export](polyth://session/${BILL}) `,
  );
  // Nothing known: the text is untouched and every id is reported.
  const blind = linkChatReferences(pasted, pastedChatReferences(pasted)!, () => undefined);
  assert.equal(blind.text, pasted);
  assert.deepEqual(blind.refs, []);
  assert.deepEqual(blind.unresolved, [TAX, NONE, BILL]);
});

test("a chat without a title still links, and the same chat twice links twice", () => {
  const untitled = linkChatReferences(TAX, pastedChatReferences(TAX)!, () => ({ sessionId: TAX, title: "" }));
  assert.equal(untitled.text, "@chat ");
  const pasted = `${TAX} ${TAX}`;
  const twice = linkChatReferences(pasted, pastedChatReferences(pasted)!, lookup);
  assert.equal(twice.text, "@Tax rounding bug @Tax rounding bug ");
  assert.equal(chatMentionSpans(twice.text, twice.refs).length, 2);
});

test("a reference is linked only where the draft reads as prose", () => {
  const at = (draft: string, marker = "|") => {
    const position = draft.indexOf(marker);
    return pasteLandsInProse(draft.replace(marker, ""), position, position);
  };
  assert.equal(at("|"), true);
  assert.equal(at("look at |"), true);
  assert.equal(at("look at | please"), true);
  assert.equal(at("(|)"), true);
  assert.equal(at("look at |, then"), true);
  assert.equal(at("first\n|"), true);
  // An id typed as an argument keeps its characters.
  assert.equal(at("!cat /tmp/|"), false, "a shell command");
  assert.equal(at("!echo |"), false, "a shell command, even after a space");
  assert.equal(at('{"sessionId":"|"}'), false, "a quoted string");
  assert.equal(at("session=|"), false, "a query");
  assert.equal(at("run `tool |`"), false, "inline code");
  assert.equal(at("```\nid |\n```"), false, "a code fence");
  assert.equal(at("/data/|"), false, "a path");
  assert.equal(at("word|"), false, "glued to a word");
  assert.equal(at("|word"), false);
  // A selection is replaced: what stands around the selection decides.
  assert.equal(pasteLandsInProse("see OLD now", 4, 7), true);
  assert.equal(pasteLandsInProse("see=OLD now", 4, 7), false);
});

test("an id confirmed a moment after the paste is swapped where it still stands, and the caret follows", () => {
  const draft = `look at ${TAX} and \`${TAX}\` then ${BILL}.`;
  const refs = swappableChatReferences(draft, new Set([TAX]));
  assert.deepEqual(refs.map((ref) => draft.slice(ref.from, ref.to)), [TAX], "only the id in prose, only the one asked for");
  const linked = linkChatReferences(draft, refs, lookup);
  assert.equal(linked.text, `look at @Tax rounding bug and \`${TAX}\` then ${BILL}.`);
  const shrink = "@Tax rounding bug".length - TAX.length;
  assert.equal(linked.caret(3), 3, "before the swap");
  assert.equal(linked.caret(8 + 10), 8 + "@Tax rounding bug".length, "inside it: after the mention");
  assert.equal(linked.caret(draft.length), draft.length + shrink, "after it: shifted by the difference");
  // Nothing to swap in a shell command, a fence, or once the text is gone.
  assert.deepEqual(swappableChatReferences(`!cat ${TAX}`, new Set([TAX])), []);
  assert.deepEqual(swappableChatReferences(`\`\`\`\n${TAX}\n\`\`\``, new Set([TAX])), []);
  assert.deepEqual(swappableChatReferences("", new Set([TAX])), []);
  assert.deepEqual(swappableChatReferences(draft, new Set()), []);
  // A mention token already is the link.
  assert.deepEqual(swappableChatReferences(`[@T](polyth://session/${TAX})`, new Set([TAX])), []);
});

test("a label that would be glued to a letter gets a space, so the send still finds it", () => {
  // A Cyrillic letter is no part of an id, so the scanner finds the id; the
  // mention must not become part of the word.
  const draft = `сесія${TAX}і далі`;
  const refs = draftChatReferences(draft);
  // Glued to letters on both sides it does not stand alone: nothing to link.
  assert.deepEqual(refs, []);
  const pasted = `[@x](polyth://session/${TAX})`;
  const linked = linkChatReferences(`a${pasted}b`, [{ id: TAX, from: 1, to: 1 + pasted.length }], lookup);
  assert.equal(linked.text, "a @Tax rounding bug b");
  assert.equal(expandChatMentions(linked.text, linked.refs), `a [@Tax rounding bug](polyth://session/${TAX}) b`);
});

test("the spans the field draws are the spans the send rewrites", () => {
  const refs = [{ label: "A", sessionId: "id-1" }, { label: "A b", sessionId: "id-2" }];
  const text = "@A, then @A b and @A again, not x@A or @Ab";
  const spans = chatMentionSpans(text, refs);
  assert.deepEqual(spans.map((span) => [text.slice(span.start, span.end), span.ref.sessionId]), [["@A", "id-1"], ["@A b", "id-2"]]);
  assert.equal(expandChatMentions(text, refs), "[@A](polyth://session/id-1), then [@A b](polyth://session/id-2) and @A again, not x@A or @Ab");
  assert.deepEqual(chatMentionSpans("no mention here", refs), []);
  assert.deepEqual(chatMentionSpans("@A", []), []);
});

test("a chat row dropped on the composer is the paste of its id, kept apart from the words around it", () => {
  const drop = (draft: string, chat: PasteChat | undefined, marker = "|") => {
    const at = draft.indexOf(marker);
    const text = draft.replace(marker, "");
    const dropped = droppedChatInsert(text, at, at, TAX, chat);
    return { ...dropped, draft: text.slice(0, at) + dropped.text + text.slice(at) };
  };
  const known = chats[TAX];
  // Written as the picker writes it, and sent as the link token.
  const empty = drop("|", known);
  assert.equal(empty.draft, "@Tax rounding bug ");
  assert.deepEqual(empty.ref, { label: "Tax rounding bug", sessionId: TAX });
  assert.equal(expandChatMentions(empty.draft, [empty.ref!]), `[@Tax rounding bug](polyth://session/${TAX}) `);
  // A drop is no argument typed against a word: a space keeps it its own.
  assert.equal(drop("compare with|", known).draft, "compare with @Tax rounding bug ");
  assert.equal(drop("see | now", known).draft, "see @Tax rounding bug now", "no second space");
  assert.equal(drop("see |, then", known).draft, "see @Tax rounding bug, then", "punctuation may follow it");
  assert.equal(drop("(|)", known).draft, "(@Tax rounding bug)");
  assert.equal(drop("first|\nsecond", known).draft, "first @Tax rounding bug \nsecond", "room before a line break too");
  // Not known yet (or not allowed): the id, a word of its own, so a later
  // confirmation can still swap it.
  const blind = drop("compare with|", undefined);
  assert.equal(blind.draft, `compare with ${TAX} `);
  assert.equal(blind.ref, undefined);
  assert.equal(blind.prose, true);
  assert.deepEqual(swappableChatReferences(blind.draft, new Set([TAX])).map((ref) => ref.id), [TAX]);
  // Inside a shell command or code the id is an argument, never a mention.
  for (const draft of ["!cat |", "run `tool |`", "```\n|\n```"]) {
    const coded = drop(draft, known);
    assert.equal(coded.ref, undefined, draft);
    assert.equal(coded.prose, false, draft);
    assert.ok(coded.text.includes(TAX), draft);
  }
  // Over a selection, what stands around the selection decides.
  const over = droppedChatInsert("see OLD now", 4, 7, TAX, known);
  assert.equal(over.text, "@Tax rounding bug");
});

test("the composer takes a navigator chat row and reads only an id-shaped payload", () => {
  assert.equal(dragKind({ types: [SESSION_MIME, SESSION_MOVE_MIME] }), "chat");
  assert.equal(dragKind({ types: [SESSION_MOVE_MIME] }), null, "the open chat only moves: nothing to mention");
  assert.equal(dragKind({ types: [PATH_MIME, "text/plain"] }), "path");
  assert.equal(dragKind({ types: ["Files"] }), "files");
  const payload = (value: string) => getDragSession({ getData: (type) => (type === SESSION_MIME ? value : "") });
  assert.equal(payload(` ${TAX} `), TAX);
  assert.equal(payload("<img src=x onerror=alert(1)>"), null);
  assert.equal(payload("x".repeat(129)), null);
});
