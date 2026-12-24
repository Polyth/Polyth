// The context card: what fills the chat's memory, how often it was shortened,
// and what stays one press away while the rest is folded.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/", width: 1280, height: 900 });
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Node: dom.Node, Event: dom.Event, getComputedStyle: dom.getComputedStyle.bind(dom),
  matchMedia: dom.matchMedia.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { contextPicture, shortenedText } = await import("../src/contextCard.ts");
const { chatMemoryState } = await import("../src/chatMemory.ts");
const { default: ChatMemoryCard } = await import("../src/components/ChatMemoryCard.tsx");
const { setRuntimeFeatures } = await import("../src/store.ts");
const { tr, setLocale } = await import("../src/i18n/index.ts");
const { api } = await import("@polyth/session/web-api");

const gauge = { known: true, inputTokens: 109_430, contextTokens: 200_000, percent: 55, level: "green", quality: "native" } as const;
const breakdown = { totalTokens: 109_430, groups: { files: 46_140, conversation: 27_260, tools: 15_880, instructions: 10_120, memory: 8_310, other: 1_720 } };

test("rows go from the biggest down, then what nobody can name, then the free space", () => {
  const picture = contextPicture(gauge, breakdown);
  assert.deepEqual(picture.rows?.map((row) => row.id), ["files", "conversation", "tools", "instructions", "memory", "other", "free"]);
  const small = contextPicture({ ...gauge, inputTokens: 100 }, { totalTokens: 100, groups: { files: 0, conversation: 10, tools: 50, instructions: 30, memory: 10, other: 0 } });
  assert.deepEqual(small.rows?.map((row) => row.id), ["tools", "instructions", "conversation", "memory", "files", "other", "free"]);
});

test("the shown rows add up exactly to the shown total, and with the free space to the window", () => {
  for (const total of [109_430, 14_249, 186_351, 999, 100_050]) {
    const seventh = total / 7;
    const groups = { files: seventh, conversation: seventh, tools: seventh, instructions: seventh, memory: seventh, other: total - 5 * seventh };
    const picture = contextPicture({ ...gauge, inputTokens: total }, { totalTokens: total, groups });
    const sum = (rows: ReadonlyArray<{ id: string; tokens: number }>) => rows.reduce((all, row) => all + row.tokens, 0);
    const rows = picture.rows!;
    assert.equal(sum(rows.filter((row) => row.id !== "free")), picture.used, String(total));
    assert.equal(sum(rows), 200_000, String(total));
  }
});

test("tokens that came after the count go to the neutral row, never into a named one", () => {
  const picture = contextPicture({ ...gauge, inputTokens: 120_000 }, breakdown);
  assert.equal(picture.used, 120_000);
  const byId = new Map(picture.rows!.map((row) => [row.id, row.tokens]));
  assert.equal(byId.get("files"), 46_100);
  assert.ok(byId.get("other")! >= 12_000);
  const larger = contextPicture({ ...gauge, inputTokens: 100_000 }, breakdown);
  assert.equal(larger.used, 109_400, "the counted total is never cut to fit an older one");
  assert.equal(larger.percent, 55);
});

test("without a breakdown or a known size there is no invented row", () => {
  assert.equal(contextPicture(gauge, null).rows, null);
  const unsized = contextPicture({ known: false, inputTokens: 5_000, contextTokens: null, percent: null, level: "unknown", quality: "native" }, breakdown);
  assert.equal(unsized.rows?.some((row) => row.id === "free"), false);
});

test("shortened memory uses each language's plural and asks for a reminder only after a loss", async () => {
  const at = new Date(2026, 11, 24, 14, 5).getTime();
  const now = new Date(2026, 11, 24, 18, 0).getTime();
  assert.equal(shortenedText({ count: 0 }, now), null);
  const one = shortenedText({ count: 1, last: { at, reason: "compacted" } }, now)!;
  assert.equal(one.title, "Earlier messages were shortened 1 time");
  assert.match(one.detail, /today/i);
  assert.equal(one.hint, null, "an ordinary compaction needs no action");
  const two = shortenedText({ count: 2, last: { at, reason: "copy" } }, now)!;
  assert.match(two.title, /2 times/);
  assert.equal(two.hint, tr("chatmemory.shortenedHint"));
  assert.doesNotMatch(shortenedText({ count: 2, last: { at, reason: "copy" } }, now + 3 * 86_400_000)!.detail, /today/i);
  await setLocale("uk");
  try {
    const title = (count: number) => shortenedText({ count, last: { at, reason: "process" } }, now)!.title;
    assert.match(title(1), /1 раз$/);
    assert.match(title(2), /2 рази$/);
    assert.match(title(5), /5 разів$/);
    assert.match(title(21), /21 раз$/);
  } finally {
    await setLocale("en");
  }
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function mountCard(options: { ready?: boolean; breakdown?: () => Promise<unknown>; shortened?: unknown; gauge?: unknown } = {}) {
  const original = { breakdown: api.contextBreakdown, shortened: api.memoryShortened };
  let asked = 0;
  let compacted = 0;
  api.contextBreakdown = (async () => { asked += 1; return options.breakdown ? options.breakdown() : breakdown; }) as typeof api.contextBreakdown;
  api.memoryShortened = (async () => options.shortened ?? { count: 0 }) as unknown as typeof api.memoryShortened;
  setRuntimeFeatures("s1", (options.ready === false ? {} : { contextBreakdown: true }) as never);
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(ChatMemoryCard, {
      sessionId: "s1", gauge: (options.gauge ?? gauge) as never, state: chatMemoryState({}, { mode: "auto" }, true), personDefault: { mode: "auto" },
      compact: { pending: false, disabled: false, run: () => { compacted += 1; } },
      children: createElement("p", { className: "package-line" }, "keep warm"),
    }));
  });
  return {
    host, asked: () => asked, compacted: () => compacted,
    text: () => host.textContent ?? "",
    wait: () => act(async () => { await settle(); await settle(); }),
    click: (selector: string) => act(async () => { (host.querySelector(selector) as unknown as HTMLElement).click(); await settle(); }),
    async unmount() {
      await act(async () => { root.unmount(); host.remove(); });
      api.contextBreakdown = original.breakdown; api.memoryShortened = original.shortened;
      setRuntimeFeatures("s1", {} as never);
    },
  };
}

test("the place for the breakdown is kept while it is counted", async () => {
  let answer!: (value: unknown) => void;
  const card = await mountCard({ breakdown: () => new Promise((resolve) => { answer = resolve; }) });
  try {
    const list = () => card.host.querySelector(".context-picture-rows")!;
    assert.equal(list().getAttribute("aria-busy"), "true");
    const waiting = list().children.length;
    await act(async () => { answer(breakdown); await settle(); });
    assert.equal(list().hasAttribute("aria-busy"), false);
    assert.equal(list().children.length, waiting, "as many rows as were kept");
    assert.ok(card.text().includes(tr("chatmemory.groupFiles")));
    assert.equal(card.asked(), 1);
  } finally { await card.unmount(); }
});

test("a harness that cannot say, or a failed count, leaves the total without an error", async () => {
  const silent = await mountCard({ ready: false });
  try {
    await silent.wait();
    assert.equal(silent.asked(), 0);
    assert.ok(silent.text().includes(tr("chatmemory.totalOnly")));
    assert.equal(silent.host.querySelector(".context-picture-rows"), null);
  } finally { await silent.unmount(); }
  const failed = await mountCard({ breakdown: async () => { throw new Error("secret detail"); } });
  try {
    await failed.wait();
    assert.ok(failed.text().includes(tr("chatmemory.totalOnly")));
    assert.doesNotMatch(failed.text(), /secret detail|error/i);
    assert.equal(failed.host.querySelector("[role=alert]"), null);
  } finally { await failed.unmount(); }
});

test("compacting is one press away; the choice and the package lines wait under one row", async () => {
  const card = await mountCard();
  try {
    await card.wait();
    const more = card.host.querySelector(".chat-memory-more")!;
    assert.equal(more.getAttribute("aria-expanded"), "false");
    assert.equal(card.host.querySelector(".package-line"), null);
    assert.equal(card.host.querySelector(".chat-memory-modes"), null);
    await card.click(".chat-memory-actions button");
    assert.equal(card.compacted(), 1);
    await card.click(".chat-memory-more");
    assert.equal(more.getAttribute("aria-expanded"), "true");
    assert.ok(card.host.querySelector(`#${more.getAttribute("aria-controls")} .chat-memory-modes`));
    assert.ok(card.host.querySelector(".package-line"));
  } finally { await card.unmount(); }
});

test("the meter has a name and a value, and the colours only repeat the named rows", async () => {
  const card = await mountCard({ shortened: { count: 2, last: { at: Date.now(), reason: "copy" } } });
  try {
    await card.wait();
    const bar = card.host.querySelector("[role=progressbar]")!;
    assert.equal(bar.getAttribute("aria-label"), tr("chatmemory.title"));
    assert.equal(bar.getAttribute("aria-valuenow"), "55");
    assert.ok(bar.getAttribute("aria-valuetext")?.includes("55%"));
    for (const row of card.host.querySelectorAll(".context-picture-rows li")) {
      assert.ok(row.querySelector("span")?.textContent?.trim());
      assert.ok(row.querySelector("b")?.textContent?.trim());
    }
    assert.ok(card.text().includes(tr("chatmemory.shortenedHint")));
  } finally { await card.unmount(); }
});

test("nearly full says what happens next", async () => {
  const card = await mountCard({ gauge: { ...gauge, inputTokens: 186_000, percent: 93, level: "red" } });
  try { assert.ok(card.text().includes(tr("chatmemory.nearlyFull"))); } finally { await card.unmount(); }
});

test("a chat opened before its first turn, or before a restart, shows the breakdown after the turn without a reload", async () => {
  const { handleProjectionBatch } = await import("../src/init.ts");
  const { activateSession, upsertSession } = await import("../src/store.ts");
  const row = (status: string, updatedAt: number) => ({ id: "s1", projectId: "p", title: "chat", status, createdAt: 1, updatedAt, resolvedHarnessId: "claude" }) as never;
  const original = api.runtimeFeatures;
  let mayAsk = false;
  let looked = 0;
  api.runtimeFeatures = (async () => { looked += 1; return mayAsk ? { contextBreakdown: true } : {}; }) as unknown as typeof api.runtimeFeatures;
  upsertSession(row("idle", 1));
  activateSession("s1");
  const card = await mountCard({ ready: false, breakdown: async () => mayAsk ? breakdown : null });
  const say = async (next: never) => { await act(async () => { handleProjectionBatch([next]); await settle(); }); await card.wait(); };
  const rows = () => card.host.querySelectorAll(".context-picture-rows li b").length;
  try {
    await card.wait();
    assert.ok(card.text().includes(tr("chatmemory.totalOnly")), "nothing may be asked before the first turn");
    assert.equal(card.asked(), 0);
    // The limits arrive in the turn, after the last context figure: only the
    // end of the turn tells the client to look again.
    await say(row("working", 2));
    mayAsk = true;
    await say(row("idle", 3));
    assert.equal(rows(), 7);
    assert.equal(looked, 1, "one look for one turn");
    // A new process knows nothing until its own first turn.
    mayAsk = false;
    await say(row("working", 4));
    assert.equal(rows(), 0);
    mayAsk = true;
    await say(row("idle", 5));
    assert.equal(rows(), 7);
  } finally {
    await card.unmount();
    api.runtimeFeatures = original;
  }
});
