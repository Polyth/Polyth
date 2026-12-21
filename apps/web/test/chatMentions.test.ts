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
const { setSessions } = await import("../src/store.ts");
const { SessionChatChip, renderMarkdown } = await import("../src/markdown/render.tsx");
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

test("a viewer who can open the chat sees its live title as a button; anyone else a plain \"a chat\"", async () => {
  setSessions("p", [row("s-ok", "Live title")]);
  const allowed = await mount(createElement(SessionChatChip, { sessionId: "s-ok" }));
  const button = allowed.querySelector("button.chat-mention");
  assert.equal(button?.textContent, "Live title");
  const denied = await mount(createElement(SessionChatChip, { sessionId: "s-hidden" }));
  assert.equal(denied.innerHTML, `<span class="chat-mention chat-mention-plain">${tr("timeline.chatMention.unavailable")}</span>`);
  // The one read of it as the reader is refused: it stays "a chat".
  await settle();
  assert.equal(denied.innerHTML, `<span class="chat-mention chat-mention-plain">${tr("timeline.chatMention.unavailable")}</span>`);
});

test("a token in message text renders the chip and never the embedded label for a viewer who cannot open it", async () => {
  setSessions("p", [row("s-ok", "Live title")]);
  const box = await mount(createElement("div", null, renderMarkdown(
    "see [@Stale label](polyth://session/s-ok) and [@Secret plans](polyth://session/s-hidden)", "m1", {},
  )));
  assert.match(box.innerHTML, />Live title</);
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
  const chips = [...box.querySelectorAll("button.chat-mention")].map((chip) => chip.textContent);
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
  assert.deepEqual([...box.querySelectorAll("button.chat-mention")].map((chip) => chip.textContent), ["Billing export"]);
  assert.ok(box.textContent!.includes(`this chat is ${TAX}`));
});

test("the pill says when its chat is working or waiting, in words too", async () => {
  setSessions("p", [
    { ...row("s-work", "Refactor"), status: "working" } as SessionProjection,
    { ...row("s-wait", "Deploy"), status: "waiting" } as SessionProjection,
    row("s-idle", "Done"),
  ]);
  const box = await mount(createElement("div", null,
    createElement(SessionChatChip, { sessionId: "s-work" }),
    createElement(SessionChatChip, { sessionId: "s-wait" }),
    createElement(SessionChatChip, { sessionId: "s-idle" })));
  const [work, wait, idle] = [...box.querySelectorAll("button.chat-mention")];
  assert.equal(work!.getAttribute("data-state"), "working");
  assert.equal(work!.querySelectorAll(".chat-mention-state").length, 1);
  assert.equal(work!.getAttribute("title"), `${tr("notify.people.open", { chat: "Refactor" })} \u00b7 ${tr("sessionStatus.working")}`);
  assert.equal(wait!.getAttribute("data-state"), "waiting");
  assert.equal(wait!.getAttribute("title"), `${tr("notify.people.open", { chat: "Deploy" })} \u00b7 ${tr("sessionStatus.waitingForYou")}`);
  assert.equal(idle!.hasAttribute("data-state"), false);
  assert.equal(idle!.querySelectorAll(".chat-mention-state").length, 0);
  assert.equal(work!.textContent, "Refactor", "the light is not text");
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
  assert.equal(box.querySelectorAll("button.chat-mention").length, 0, "nothing is claimed before the read answers");
  assert.equal(box.querySelectorAll(".chat-mention-plain").length, 3, "until then a mention is \"a chat\"");
  assert.ok(box.textContent!.includes("or polyth://session/s-elsewhere"), "and the bare link stays as written");
  assert.ok(!box.innerHTML.includes("Old"));
  answerHeldReads();
  await settle();
  assert.deepEqual([...box.querySelectorAll("button.chat-mention")].map((chip) => chip.textContent), ["Shop sync", "Shop sync", "Shop sync"]);
  assert.equal(box.querySelectorAll(".chat-mention-plain").length, 1, "a chat the reader cannot open stays \"a chat\"");
  assert.ok(!box.innerHTML.includes("Old"));
  assert.deepEqual([...reads].sort(), ["s-denied", "s-elsewhere"], "one read per chat, however often it is named");
  // The answer is remembered: a second message asks nothing.
  const again = await mount(createElement("div", null, renderMarkdown("[@y](polyth://session/s-elsewhere) [@z](polyth://session/s-denied)", "m8", {})));
  await settle();
  assert.equal(again.querySelectorAll("button.chat-mention").length, 1);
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
