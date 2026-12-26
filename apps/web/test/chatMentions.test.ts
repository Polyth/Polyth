// `@` chat references: the picker's Chats group and the timeline chip.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ChatMentionCandidateDto, SessionProjection } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, location: dom.location, HTMLElement: dom.HTMLElement,
  Element: dom.Element, Node: dom.Node, Event: dom.Event, CustomEvent: dom.CustomEvent,
  getComputedStyle: dom.getComputedStyle, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");

const chats: ChatMentionCandidateDto[] = [
  { sessionId: "s-old", title: "Billing import", updatedAt: 10 },
  { sessionId: "s-new", title: "Billing export", updatedAt: 20 },
  { sessionId: "s-other", title: "Garden", updatedAt: 30 },
];

const { chatMentionOptions, mentionAndFileAutocomplete, groupAutocompleteOptions } = await import("../src/composer/discovery.ts");
const { activateSession, getState, setSessions } = await import("../src/store.ts");
const { SessionChatChip, TextWithChats, renderMarkdown } = await import("../src/markdown/render.tsx");
const { chatRuns, resetReferencedChatReads } = await import("../src/sessionRefs.ts");
const { api } = await import("@polyth/session/web-api");
const { tr } = await import("../src/i18n/index.ts");

// A chat the reader's list does not hold is read once, as the reader. No
// server here: every read is refused unless a test serves it. A test that
// looks at the page while a read is out holds the answers back (`held`) and
// lets them go itself: a timer would race the render on a busy machine.
const reads: string[] = [];
let served: Record<string, SessionProjection> = {};
let held: Array<() => void> | null = null;
const answerHeldReads = (): void => {
  const waiting = held ?? [];
  held = null;
  for (const answer of waiting) answer();
};
api.getSession = (async (id: string) => {
  reads.push(id);
  if (held) await new Promise<void>((resolve) => { held!.push(resolve); });
  const row = served[id];
  if (!row) throw Object.assign(new Error("not found"), { status: 404 });
  return row;
}) as typeof api.getSession;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
// Opening a chat reads its history; an empty one is enough here.
globalThis.fetch = (async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

test("the picker lists chats newest first, matched by title, inserting @Title (the send writes the token)", () => {
  assert.deepEqual(chatMentionOptions(chats, "").map((o) => o.chat?.sessionId), ["s-other", "s-new", "s-old"]);
  const hits = chatMentionOptions(chats, "BILLING");
  assert.deepEqual(hits.map((o) => o.chat?.sessionId), ["s-new", "s-old"]);
  assert.equal(hits[0]!.value, "@Billing export ");
  assert.deepEqual(hits[0]!.chat, { sessionId: "s-new", title: "Billing export" });
  assert.equal(hits[0]!.presentation?.groupId, "chats");
});

test("Chats sit between People and Files in the one @ picker", () => {
  const view = mentionAndFileAutocomplete(
    [{ userId: "u1", name: "Bill", access: "view" }], "bill", "done", [{ path: "bill.ts", kind: "file" }], [], chats,
  );
  const groups = groupAutocompleteOptions(view.options);
  assert.deepEqual(groups.map((g) => g.id), ["people", "chats", "files"]);
  assert.equal(groups[1]!.label, tr("composer.chats.group"));
  // Nothing offered (a new chat has no chats list): files alone, as before.
  assert.deepEqual(mentionAndFileAutocomplete([], "zz", "done", [], [], []).options, []);
});

const row = (id: string, title: string): SessionProjection =>
  ({ id, projectId: "p", title, status: "idle", createdAt: 1, updatedAt: 1 }) as SessionProjection;

const mounted: Array<{ unmount(): void }> = [];
async function mount(node: unknown): Promise<HTMLElement> {
  const container = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(container as never);
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => { root.render(node as never); });
  return container;
}
// Each test starts with nothing on the page: a chip left from an earlier test
// would read its chat again when the list under it changes.
test.beforeEach(async () => {
  answerHeldReads();
  await settle();
  await act(async () => { for (const root of mounted.splice(0)) root.unmount(); });
  reads.length = 0;
});

test("a viewer who can open the chat sees its live title as a link; anyone else a plain \"a chat\"", async () => {
  setSessions("p", [row("s-ok", "Live title")]);
  const allowed = await mount(createElement(SessionChatChip, { sessionId: "s-ok" }));
  const link = allowed.querySelector("a.chat-mention");
  assert.equal(link?.textContent, "Live title");
  assert.equal(link?.getAttribute("href"), "/p/p/s/s-ok");
  const denied = await mount(createElement(SessionChatChip, { sessionId: "s-hidden" }));
  assert.equal(denied.innerHTML, `<span class="chat-mention chat-mention-plain">${tr("timeline.chatMention.unavailable")}</span>`);
  // The one read of it as the reader is refused: it stays "a chat".
  await settle();
  assert.equal(denied.innerHTML, `<span class="chat-mention chat-mention-plain">${tr("timeline.chatMention.unavailable")}</span>`);
});

test("a turn another chat stopped names that chat as a link and offers to continue", async () => {
  const { default: TurnIncompleteNotice } = await import("../src/components/TurnIncompleteNotice.tsx");
  setSessions("p", [row("s-ok", "Bug triage")]);
  let continued = 0;
  const box = await mount(createElement(TurnIncompleteNotice, {
    notice: { kind: "notice", id: "n1", eventSeq: 9, topic: "turn-stopped-by-chat", bySessionId: "s-ok", time: 1 },
    onContinue: () => { continued += 1; },
  }));
  assert.equal(box.querySelector(".turn-incomplete-fact")?.textContent, tr("timeline.stoppedByChat"));
  assert.equal(box.querySelector("a.chat-mention")?.textContent, "Bug triage");
  await act(async () => { box.querySelector<HTMLButtonElement>("button.turn-incomplete-continue")!.click(); });
  assert.equal(continued, 1);
});

test("a token in message text renders the chip and never the embedded label for a viewer who cannot open it", async () => {
  setSessions("p", [row("s-ok", "Live title")]);
  const box = await mount(createElement("div", null, renderMarkdown(
    "see [@Stale label](polyth://session/s-ok) and [@Secret plans](polyth://session/s-hidden)", "m1", {},
  )));
  assert.equal(box.textContent, `see Live title and ${tr("timeline.chatMention.unavailable")}`);
  assert.ok(!box.innerHTML.includes("Stale label") && !box.innerHTML.includes("Secret plans"));
  assert.ok(box.innerHTML.includes(tr("timeline.chatMention.unavailable")));
});

const TAX = "4e5ec855-28a1-4e3f-b3a3-28b86aa486e8";
const BILL = "9b2f6c1e-7d34-4c58-a1e9-3f0b5d7c2a46";
const NONE = "11111111-2222-4333-8444-555555555555";

test("a chat named by its id reads as that chat; a UUID that is no chat of mine stays as written", async () => {
  setSessions("p", [row(TAX, "Tax rounding bug"), row(BILL, "Billing export")]);
  const box = await mount(createElement("div", null, renderMarkdown(
    `Look at ${TAX}, then \`${BILL}\` and (${TAX.toUpperCase()}). Not mine: ${NONE}.`, "m3", {},
  )));
  const chips = [...box.querySelectorAll("a.chat-mention")].map((chip) => chip.textContent);
  assert.deepEqual(chips, ["Tax rounding bug", "Billing export", "Tax rounding bug"], "prose, a whole code span, and capitals");
  assert.ok(!box.textContent!.includes(TAX) && !box.textContent!.includes(BILL), "the id gives way to the title");
  assert.ok(box.textContent!.includes(`Not mine: ${NONE}.`), "an unknown UUID is text, not \"a chat\"");
  assert.equal(box.querySelectorAll(".chat-mention-plain").length, 0);
  await settle();
  assert.deepEqual(reads, [], "a bare id never asks the server: a UUID may be anything");
});

test("an id inside a path, an address, a file name or longer code is left alone", async () => {
  setSessions("p", [row(TAX, "Tax rounding bug")]);
  const text = [
    `/data/worktrees/${TAX}/src/a.ts`, `https://example.com/item/${TAX}`, `${TAX}.jsonl`, `session=${TAX}`,
    `\`polyth session.get ${TAX}\``, `[label ${TAX}](https://example.com)`,
  ].join(" · ");
  const box = await mount(createElement("div", null, renderMarkdown(text, "m4", {})));
  assert.equal(box.querySelectorAll(".chat-mention").length, 0, box.textContent!.slice(0, 120));
  // A fenced block is code: nothing in it is redrawn.
  const fenced = await mount(createElement("div", null, renderMarkdown(`\`\`\`\n${TAX}\n\`\`\``, "m5", {})));
  assert.equal(fenced.querySelectorAll(".chat-mention").length, 0);
  assert.ok(fenced.textContent!.includes(TAX));
});

test("the chat being read is not a link to itself", async () => {
  setSessions("p", [row(TAX, "Tax rounding bug"), row(BILL, "Billing export")]);
  const box = await mount(createElement("div", null, renderMarkdown(
    `this chat is ${TAX}, the other is ${BILL}`, "m6", { resourceContext: { projectId: "p", sessionId: TAX } },
  )));
  assert.deepEqual([...box.querySelectorAll("a.chat-mention")].map((chip) => chip.textContent), ["Billing export"]);
  assert.ok(box.textContent!.includes(`this chat is ${TAX}`));
});

test("the tooltip says what a click does and whether the chat is working or waiting", async () => {
  setSessions("p", [
    { ...row("s-work", "Refactor"), status: "working" } as SessionProjection,
    { ...row("s-wait", "Deploy"), status: "waiting" } as SessionProjection,
    row("s-idle", "Done"),
  ]);
  const box = await mount(createElement("div", null,
    createElement(SessionChatChip, { sessionId: "s-work" }),
    createElement(SessionChatChip, { sessionId: "s-wait" }),
    createElement(SessionChatChip, { sessionId: "s-idle" })));
  assert.deepEqual([...box.querySelectorAll("a.chat-mention")].map((chip) => chip.getAttribute("title")), [
    `${tr("notify.people.open", { chat: "Refactor" })} \u00b7 ${tr("sessionStatus.working")}`,
    `${tr("notify.people.open", { chat: "Deploy" })} \u00b7 ${tr("sessionStatus.waitingForYou")}`,
    tr("notify.people.open", { chat: "Done" }),
  ]);
});

const names = (box: HTMLElement): Array<string | null> => [...box.querySelectorAll("a.chat-mention")].map((chip) => chip.textContent);
const drawn = (text: string, key: string, doc: Parameters<typeof renderMarkdown>[2] = {}) =>
  mount(createElement("div", null, renderMarkdown(text, key, doc)));

test("a shortened id reads as the one chat of the reader's list it can mean", async () => {
  setSessions("p", [row(TAX, "Tax rounding bug"), row(BILL, "Billing export")]);
  // The way agents write one: the first 8 characters, often as code; an
  // isolated workspace is named by the first 12, with or without the hyphen.
  const box = await drawn("Session `4e5ec855` waits for 9B2F6C1E-7D34, see 9b2f6c1e7d34 and 4e5ec855\u2026", "s1");
  assert.deepEqual(names(box), ["Tax rounding bug", "Billing export", "Billing export", "Tax rounding bug"]);
  assert.ok(!/4e5ec855|9b2f6c1e/i.test(box.textContent!), "the shortened id gives way to the title");
  // A commit, a date and a longer hash have the same shape and stay as written.
  const commit = await drawn("Commit `0badc0de` of 20261224, not `4e5ec8551`", "s2");
  assert.deepEqual(names(commit), []);
  assert.equal(commit.textContent, "Commit 0badc0de of 20261224, not 4e5ec8551");
  await settle();
  assert.deepEqual(reads, [], "such a word never asks the server");
});

test("a shortened id that could mean two chats names neither, until it says enough", async () => {
  const twin = "4e5ec855-9999-4e3f-b3a3-28b86aa486e8";
  setSessions("p", [row(TAX, "Tax rounding bug"), row(twin, "Tax export")]);
  const box = await drawn("4e5ec855 or 4e5ec855-9999", "s3");
  assert.deepEqual(names(box), ["Tax export"]);
  assert.equal(box.textContent, "4e5ec855 or Tax export");
});

test("a shortened id inside a branch, a path, a file name or longer code is left alone", async () => {
  setSessions("p", [row(TAX, "Tax rounding bug")]);
  const box = await drawn([
    "`polyth/isolate/4e5ec85528a1`", "/data/4e5ec855/src", "4e5ec855.jsonl", "https://example.com/4e5ec855", "`git show 4e5ec855`",
  ].join(" \u00b7 "), "s4");
  assert.deepEqual(names(box), []);
  // Nor does the chat being read link to itself.
  const own = await drawn("this is 4e5ec855", "s5", { resourceContext: { projectId: "p", sessionId: TAX } });
  assert.equal(own.textContent, "this is 4e5ec855");
  assert.deepEqual(names(own), []);
});

test("a chat's address reads as the chat, however its link is worded; any other address stays a link", async () => {
  setSessions("p", [row(TAX, "Tax rounding bug")]);
  const box = await drawn([
    `http://localhost/p/p/s/${TAX}`, `[the fix](https://polyth.example.org/p/other/s/${TAX})`, `[here](/p/p/s/${TAX})`,
  ].join(" \u00b7 "), "a1");
  assert.deepEqual(names(box), ["Tax rounding bug", "Tax rounding bug", "Tax rounding bug"]);
  await settle();
  assert.deepEqual(reads, []);
  // Another server's chat is not this reader's: the address opens as before.
  const other = await drawn(`[the fix](https://polyth.example.org/p/x/s/${NONE})`, "a2");
  await settle();
  assert.deepEqual(names(other), []);
  assert.equal(other.querySelector("a.md-link")?.getAttribute("href"), `https://polyth.example.org/p/x/s/${NONE}`);
  assert.deepEqual(reads, [], "and its id is never sent to this one");
  // An address of this very server is as explicit as a mention: read once.
  const mine = await drawn(`http://localhost/p/x/s/${NONE}`, "a3");
  await settle();
  assert.deepEqual(reads, [NONE]);
  assert.equal(mine.querySelector("a.md-link")?.textContent, `http://localhost/p/x/s/${NONE}`);
});

test("plain words that are no Markdown name chats the same way", async () => {
  setSessions("p", [row(TAX, "Tax rounding bug")]);
  const box = await mount(createElement("p", null, createElement(TextWithChats, { text: `Merge [@Old](polyth://session/${TAX}) *today*, see 4e5ec855` })));
  assert.equal(box.textContent, "Merge Tax rounding bug *today*, see Tax rounding bug");
  assert.equal(names(box).length, 2);
});

test("an agent's question links to the chats it names; an option is a choice, so it names them in words", async () => {
  const { default: QuestionPrompt } = await import("../src/components/QuestionCards.tsx");
  setSessions("p", [row("s-ok", "Live title")]);
  const link = "[@Old title](polyth://session/s-ok)";
  const m = {
    kind: "question" as const, id: "question-1", eventSeq: 1, requestId: "r1", status: "pending" as const, time: 1,
    questions: [{ id: "a", prompt: `Merge ${link}?`, type: "single", options: [
      { label: `Merge ${link}`, value: "yes", description: `${link} is green` }, { label: "Wait", value: "no" },
    ] }],
  };
  const texts = (box: HTMLElement, selector: string) => [...box.querySelectorAll(selector)].map((node) => node.textContent);
  const open = await mount(createElement(QuestionPrompt, { m: m as never, sessionId: "s-asks" }));
  assert.match(open.querySelector(".question-prompt")!.textContent!, /^Merge Live title\?/);
  assert.deepEqual(texts(open, ".question-option-label").slice(0, 2), ["Merge Old title", "Wait"]);
  assert.deepEqual(texts(open, "a.chat-mention"), ["Live title", "Live title"]);
  assert.equal(open.querySelector(".question-option-label a"), null);
  assert.equal(open.querySelector(".question-options")!.getAttribute("aria-label"), "Merge Old title?");
  assert.ok(!open.innerHTML.includes("polyth:"));
  const { default: QuestionRecord } = await import("../src/components/QuestionRecord.tsx");
  const answered = { ...m, status: "answered" as const, answers: { a: "yes" }, answeredSeq: 2 };
  const kept = await mount(createElement(QuestionRecord, { m: answered as never }));
  assert.deepEqual(texts(kept, ".question-record-prompt"), ["Merge Live title?"]);
  assert.deepEqual(texts(kept, ".question-answer-text"), ["Merge Live title"]);
});

test("a click opens the chat with Back to the one being read; the browser keeps its own ways to open a link", async () => {
  setSessions("p", [row(TAX, "Tax rounding bug"), row(BILL, "Billing export")]);
  served = { [TAX]: row(TAX, "Tax rounding bug") };
  await act(async () => { activateSession(BILL); });
  const box = await drawn(`see [@x](polyth://session/${TAX})`, "c1");
  const link = box.querySelector("a.chat-mention")!;
  const press = (init: MouseEventInit): boolean => {
    const event = new dom.MouseEvent("click", { bubbles: true, cancelable: true, ...init } as never);
    link.dispatchEvent(event as never);
    return event.defaultPrevented;
  };
  // Stopped here, or the test page would follow the link.
  box.addEventListener("click", (event) => event.preventDefault());
  let taken = false;
  dom.document.body.addEventListener("click", () => { taken = true; }, { capture: true, once: true });
  await act(async () => { press({ ctrlKey: true }); });
  assert.equal(taken, true);
  assert.equal(getState().sessionOrigins[TAX], undefined, "a new tab leaves this one alone");
  assert.equal(getState().openingSessionId, null);
  await act(async () => { press({}); });
  await settle();
  assert.equal(getState().activeSessionId, TAX);
  assert.deepEqual(getState().sessionOrigins[TAX], { kind: "session", sessionId: BILL });
  await act(async () => { activateSession(null); });
  served = {};
});

test("a mention of a chat in another project is read once as the reader and then shows its title", async () => {
  resetReferencedChatReads();
  setSessions("p", [row("s-ok", "Live title")]);
  served = { "s-elsewhere": { ...row("s-elsewhere", "Shop sync"), projectId: "q" } as SessionProjection };
  const text = "see [@Old](polyth://session/s-elsewhere) and [@Old](polyth://session/s-elsewhere), not [@x](polyth://session/s-denied), or polyth://session/s-elsewhere";
  held = [];
  const box = await mount(createElement("div", null, renderMarkdown(text, "m7", {})));
  await settle();
  assert.deepEqual([...reads].sort(), ["s-denied", "s-elsewhere"], "both reads are out");
  assert.equal(box.querySelectorAll("a.chat-mention").length, 0, "nothing is claimed before the read answers");
  assert.equal(box.querySelectorAll(".chat-mention-plain").length, 3, "until then a mention is \"a chat\"");
  assert.ok(box.textContent!.includes("or polyth://session/s-elsewhere"), "and the bare link stays as written");
  assert.ok(!box.innerHTML.includes("Old"));
  answerHeldReads();
  await settle();
  assert.deepEqual([...box.querySelectorAll("a.chat-mention")].map((chip) => chip.textContent), ["Shop sync", "Shop sync", "Shop sync"]);
  assert.equal(box.querySelectorAll(".chat-mention-plain").length, 1, "a chat the reader cannot open stays \"a chat\"");
  assert.ok(!box.innerHTML.includes("Old"));
  assert.deepEqual([...reads].sort(), ["s-denied", "s-elsewhere"], "one read per chat, however often it is named");
  // The answer is remembered: a second message asks nothing.
  const again = await mount(createElement("div", null, renderMarkdown("[@y](polyth://session/s-elsewhere) [@z](polyth://session/s-denied)", "m8", {})));
  await settle();
  assert.equal(again.querySelectorAll("a.chat-mention").length, 1);
  assert.equal(reads.length, 2);
  served = {};
});

test("running text is cut at the chats it names, tokens included", () => {
  assert.deepEqual(chatRuns("plain words"), [{ text: "plain words" }]);
  const token = `[@T](polyth://session/${TAX})`;
  assert.deepEqual(chatRuns(`a ${token} b ${BILL}.`), [
    { text: "a " }, { text: token, chat: { id: TAX, kind: "mention" } },
    { text: " b " }, { text: BILL, chat: { id: BILL, kind: "id" } }, { text: "." },
  ]);
  assert.deepEqual(chatRuns(`a ${token}, 9B2F6C1E.`), [
    { text: "a " }, { text: token, chat: { id: TAX, kind: "mention" } },
    { text: ", " }, { text: "9B2F6C1E", chat: { id: "9b2f6c1e", kind: "short" } }, { text: "." },
  ], "a shortened id is marked as only a beginning, and never found inside a whole one");
  assert.deepEqual(chatRuns(`x/${TAX}`), [{ text: `x/${TAX}` }], "an id inside a path is not cut out");
});

test("malformed or unknown-scheme links still render as before", async () => {
  const box = await mount(createElement("div", null, renderMarkdown(
    "[a](polyth://session/) [b](polyth://file/x) [c](https://example.com)", "m2", {},
  )));
  assert.ok(!box.innerHTML.includes("chat-mention"));
  assert.match(box.innerHTML, /href="https:\/\/example.com"/);
});

test("a guide link is a button only while a package registers that guide", async () => {
  const { registerGuideLink, resetGuideForTest } = await import("../src/guideSpotlight.ts");
  resetGuideForTest();
  let opened = 0;
  const off = registerGuideLink("start/meet-start", () => { opened += 1; return true; });
  const box = await mount(createElement("div", null, renderMarkdown(
    "[Show me](polyth://guide/start/meet-start) or [Gone](polyth://guide/old/thing)", "m-guide", {},
  )));
  const button = box.querySelector("button.guide-link");
  assert.ok(button, "the registered guide is a button");
  assert.match(button!.textContent ?? "", /Show me/);
  assert.equal(box.querySelectorAll("button.guide-link").length, 1, "an unregistered guide is plain text");
  assert.match(box.textContent ?? "", /Gone/);
  assert.equal(box.querySelector("a[href^='polyth://guide']"), null, "never a raw link");
  await act(async () => { (button as unknown as { click(): void }).click(); });
  assert.equal(opened, 1);
  await act(async () => { off(); });
  assert.equal(box.querySelector("button.guide-link"), null, "the button leaves with its package");
  assert.match(box.textContent ?? "", /Show me/);
});
