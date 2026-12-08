// Mounted check: people's messages render as chat bubbles. One's own sit at
// the inline end; a run shares one name (first bubble) and one mark and tail
// (last bubble); a time divider opens each stretch; a one-to-one conversation
// names nobody, a second other voice names every run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { JsonObject, SessionEvent } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MutationObserver: dom.MutationObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
dom.localStorage.setItem("polyth.activeAccount", "usr_ann");

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Timeline } = await import("../src/components/Timeline.tsx");
const {
  activateProject, activateSession, applyEvent, beginPendingPersonMessage, endPendingPersonMessage, getState, reduceSessionModel, setSessions,
} = await import("../src/store.ts");
const { tr } = await import("../src/i18n/index.ts");

const ANN = { userId: "usr_ann", name: "Ann Lee" };
const BEA = { userId: "usr_bea", name: "Bea" };
const CY = { userId: "usr_cy", name: "Cy" };
const start = Date.UTC(2026, 9, 13, 9, 0);

async function mount(sessionId: string, messages: Array<[number, typeof ANN, string, Partial<{ attachments: unknown }>?]>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    activateProject("family");
    setSessions("family", [{ id: sessionId, projectId: "family", title: "Talk", status: "idle", purpose: "conversation", createdAt: 1, updatedAt: 1 }]);
    activateSession(sessionId);
    messages.forEach(([minute, author, text, extra], index) => applyEvent({
      id: `${sessionId}-${index + 1}`, sessionId, seq: index + 1, time: start + minute * 60_000,
      type: "person/message", data: { text, author, mentions: [], ...(extra ?? {}) } as JsonObject, v: 1,
    } satisfies SessionEvent));
    root.render(createElement(Timeline, { model: reduceSessionModel(sessionId, getState().events[sessionId] ?? []) }));
  });
  return {
    host,
    rerender() {
      root.render(createElement(Timeline, { model: reduceSessionModel(sessionId, getState().events[sessionId] ?? []) }));
    },
    async unmount() {
      await act(async () => { activateSession(null); setSessions("family", []); });
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

const rowsOf = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>(".msg.person-message")].map((row) => ({
  own: row.classList.contains("is-own"),
  continued: row.classList.contains("is-continued"),
  author: row.querySelector(".person-message-author")?.textContent ?? null,
  mark: row.querySelector(".person-message-mark")?.textContent ?? null,
  // The words alone: in a group the run's first bubble also opens with its
  // author's name.
  text: [...(row.querySelector(".person-message-text")?.childNodes ?? [])]
    .filter((node) => !(node as Element).classList?.contains("person-message-author"))
    .map((node) => node.textContent).join(""),
}));

test("a one-to-one conversation shows bubbles without names", async () => {
  const view = await mount("pair", [[0, ANN, "HI"], [18, BEA, "what's up?"], [18, BEA, "XD"], [19, ANN, "nada"]]);
  try {
    assert.deepEqual(rowsOf(view.host), [
      { own: true, continued: false, author: null, mark: null, text: "HI" },
      { own: false, continued: true, author: null, mark: null, text: "what's up?" },
      { own: false, continued: false, author: null, mark: null, text: "XD" },
      { own: true, continued: false, author: null, mark: null, text: "nada" },
    ]);
    // The first message and the one after a quiet stretch open with a divider.
    const dividers = [...view.host.querySelectorAll(".person-message-divider")];
    assert.equal(dividers.length, 2);
    assert.equal(dividers[0]!.nextElementSibling?.getAttribute("data-message-seq"), "1");
    assert.equal(dividers[1]!.nextElementSibling?.getAttribute("data-message-seq"), "2");
    // Every bubble keeps its exact time for the pointer and screen readers.
    assert.equal(view.host.querySelectorAll(".person-message-line > .person-message-time").length, 4);
  } finally {
    await view.unmount();
  }
});

test("a second other voice names each run and marks its last bubble", async () => {
  const view = await mount("group", [[0, BEA, "one"], [1, BEA, "two"], [2, CY, "👍"], [3, ANN, "mine"]]);
  try {
    assert.deepEqual(rowsOf(view.host), [
      { own: false, continued: true, author: "Bea", mark: null, text: "one" },
      { own: false, continued: false, author: null, mark: "B", text: "two" },
      { own: false, continued: false, author: "Cy", mark: "C", text: "👍" },
      { own: true, continued: false, author: null, mark: null, text: "mine" },
    ]);
    const emoji = view.host.querySelector<HTMLElement>(".msg.person-message[data-message-seq='3'] .person-message-text");
    assert.equal(emoji?.classList.contains("is-emoji"), true);
    assert.equal(emoji?.dataset.emoji, "1");
    // Each voice has its own colour: on its name (inside the run's first
    // bubble) and on its monogram; one's own bubbles carry none.
    const toneOf = (seq: number, part: string) => view.host
      .querySelector(`.msg.person-message[data-message-seq='${seq}'] ${part}`)?.getAttribute("data-person-tone") ?? null;
    assert.equal(Boolean(view.host.querySelector(".msg.person-message[data-message-seq='1'] .person-message-text > .person-message-author")), true);
    const bea = toneOf(1, ".person-message-author");
    assert.notEqual(bea, null);
    assert.equal(toneOf(2, ".person-message-mark"), bea, "the name and the mark of one person match");
    assert.notEqual(toneOf(3, ".person-message-author"), bea, "two people never share a colour");
    assert.equal(toneOf(3, ".person-message-mark"), toneOf(3, ".person-message-author"));
    assert.equal(view.host.querySelector(".msg.person-message.is-own [data-person-tone]"), null);
  } finally {
    await view.unmount();
  }
});

test("a person message shows the attachments it carried", async () => {
  const view = await mount("files", [[0, BEA, "see this", { attachments: [
    { id: "att-shot", name: "screen.png", mime: "image/png", size: 1024, kind: "url", url: "https://example.com/screen.png" },
  ] }], [1, ANN, "thanks"]]);
  try {
    const row = view.host.querySelector<HTMLElement>(".msg.person-message[data-message-seq='1']");
    assert.ok(row);
    assert.equal(row.querySelectorAll(".person-message-stack .attachment-pill").length, 1);
    assert.match(row.querySelector(".att-name")?.textContent ?? "", /screen\.png/);
    // The next message is its own bubble without pills.
    assert.equal(view.host.querySelector(".msg.person-message[data-message-seq='2'] .attachment-pill"), null);
  } finally {
    await view.unmount();
  }
});

test("attachments sent without words stand on their own, with no empty bubble", async () => {
  const photo = { id: "att-photo", name: "IMG_1.jpg", mime: "image/jpeg", size: 2048, kind: "image", url: "https://example.com/1.jpg", path: "_inbox/IMG_1.jpg" };
  const file = { id: "att-file", name: "report.pdf", mime: "application/pdf", size: 4096, kind: "file", path: "_inbox/report.pdf" };
  const view = await mount("media", [[0, BEA, "hi"], [1, CY, "", { attachments: [photo] }], [2, ANN, "", { attachments: [file] }]]);
  try {
    const row = (seq: number) => view.host.querySelector<HTMLElement>(`.msg.person-message[data-message-seq='${seq}']`)!;
    assert.equal(row(1).classList.contains("is-media-only"), false);
    assert.ok(row(1).querySelector(".person-message-text"));
    for (const seq of [2, 3]) {
      assert.equal(row(seq).classList.contains("is-media-only"), true);
      assert.equal(row(seq).querySelector(".person-message-text"), null, `message ${seq} draws no bubble`);
      assert.equal(row(seq).querySelectorAll(".attachment-pill").length, 1);
    }
    // In a group the run's name still opens it, above the photo; one's own has none.
    assert.equal(row(2).querySelector(".person-message-stack > .person-message-author")?.textContent, "Cy");
    assert.equal(row(3).querySelector(".person-message-author"), null);
  } finally {
    await view.unmount();
  }
});

test("a prompt of attachments alone shows its cards without an empty bubble", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const sessionId = "prompt-media";
  const card = { id: "att-brief", name: "brief.pdf", mime: "application/pdf", size: 4096, kind: "file", path: "_inbox/brief.pdf" };
  await act(async () => {
    activateProject("family");
    setSessions("family", [{ id: sessionId, projectId: "family", title: "Work", status: "idle", createdAt: 1, updatedAt: 1 }]);
    activateSession(sessionId);
    [{ text: "look", attachments: [card] }, { text: "", attachments: [card] }].forEach((data, index) => applyEvent({
      id: `${sessionId}-${index + 1}`, sessionId, seq: index + 1, time: start + index * 60_000,
      type: "user/message", data: data as unknown as JsonObject, v: 1,
    } satisfies SessionEvent));
    root.render(createElement(Timeline, { model: reduceSessionModel(sessionId, getState().events[sessionId] ?? []) }));
  });
  try {
    const prompts = [...host.querySelectorAll<HTMLElement>(".msg.user")];
    assert.equal(prompts.length, 2);
    assert.ok(prompts[0]!.querySelector(".bubble"));
    assert.equal(prompts[1]!.classList.contains("is-media-only"), true);
    assert.equal(prompts[1]!.querySelector(".bubble"), null);
    assert.equal(prompts[1]!.querySelectorAll(".attachment-pill").length, 1);
  } finally {
    await act(async () => { activateSession(null); setSessions("family", []); });
    await act(async () => root.unmount());
    host.remove();
  }
});

async function mountRequest(sessionId: string, approver: typeof ANN, author: typeof ANN, resolved?: "shared" | "declined") {
  const request = { people: [{ userId: "u-cara", name: "Cara Bell" }], approver };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    activateProject("family");
    setSessions("family", [{ id: sessionId, projectId: "family", title: "Talk", status: "idle", createdAt: 1, updatedAt: 1 }]);
    activateSession(sessionId);
    applyEvent({
      id: `${sessionId}-1`, sessionId, seq: 1, time: start, type: "person/message",
      data: { text: "@Cara look", author, mentions: [], accessRequest: request } as JsonObject, v: 1,
    } satisfies SessionEvent);
    if (resolved) {
      applyEvent({
        id: `${sessionId}-2`, sessionId, seq: 2, time: start + 1, type: "person/access-resolved",
        data: { messageSeq: 1, outcome: resolved, by: approver, people: request.people } as JsonObject, v: 1,
      } satisfies SessionEvent);
    }
    root.render(createElement(Timeline, { model: reduceSessionModel(sessionId, getState().events[sessionId] ?? []) }));
  });
  return {
    host,
    note: () => host.querySelector(".person-message-access")?.textContent ?? null,
    buttons: () => [...host.querySelectorAll(".person-message-access button")].map((button) => button.textContent),
    async unmount() {
      await act(async () => { activateSession(null); setSessions("family", []); });
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

test("whoever was asked answers under the message; the answer goes to the server", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(url.includes("/access") ? '{"outcome":"shared","people":["u-cara"]}' : "{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const view = await mountRequest("asked-chat", ANN, BEA);
  try {
    assert.deepEqual(view.buttons(), [tr("composer.people.access.share"), tr("timeline.personAccess.notNow")]);
    assert.match(view.note() ?? "", /Cara/);
    await act(async () => {
      view.host.querySelector<HTMLButtonElement>(".person-message-access .is-primary")!.click();
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.deepEqual(calls.map((call) => call.body), [{ decision: "share" }]);
    assert.match(calls[0]!.url, /\/api\/sessions\/asked-chat\/person-messages\/1\/access$/);
  } finally {
    await view.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("whoever asked follows the request; everyone else sees only the message", async () => {
  const mine = await mountRequest("asking-chat", BEA, ANN);
  assert.equal(mine.note(), tr("timeline.personAccess.asked", { name: "Bea" }));
  assert.deepEqual(mine.buttons(), []);
  await mine.unmount();

  const others = await mountRequest("third-chat", BEA, CY);
  assert.equal(others.note(), null);
  await others.unmount();
});

test("the answer replaces the request, for both of them", async () => {
  const shared = await mountRequest("shared-chat", BEA, ANN, "shared");
  assert.equal(shared.note(), tr("timeline.personAccess.shared", { names: "Cara" }));
  assert.equal(shared.host.querySelector(".person-mention")?.textContent, "@Cara", "the name is a mention now");
  await shared.unmount();

  const declined = await mountRequest("declined-chat", ANN, BEA, "declined");
  assert.equal(declined.note(), tr("timeline.personAccess.declined", { names: "Cara" }));
  assert.deepEqual(declined.buttons(), []);
  await declined.unmount();
});

test("a sent message stands in the transcript at once and its own event takes its place", async () => {
  const sessionId = "instant-chat";
  const chat = await mount(sessionId, [[0, BEA, "Hi"], [1, ANN, "Hello"]]);
  const bubbles = () => [...chat.host.querySelectorAll<HTMLElement>(".msg.person-message")];
  const texts = () => bubbles().map((row) => row.querySelector(".person-message-text")?.textContent);

  await act(async () => beginPendingPersonMessage({
    id: "op-1", sessionId, text: "On my way", attachments: [], mentions: [], author: { userId: ANN.userId }, time: start + 2 * 60_000,
  }));
  assert.deepEqual(texts(), ["Hi", "Hello", "On my way"], "the bubble is there before the server answers");
  const standIn = bubbles()[2]!;
  assert.ok(standIn.classList.contains("is-own") && standIn.classList.contains("is-sending"));
  assert.ok(standIn.classList.contains("is-continuation"), "it joins its author's run");
  assert.ok(bubbles()[1]!.classList.contains("is-continued"), "and the bubble before hands it the tail");

  // Someone else's message lands first, then the sent message's own event.
  await act(async () => {
    applyEvent({
      id: `${sessionId}-3`, sessionId, seq: 3, time: start + 2 * 60_000 + 500,
      type: "person/message", data: { text: "Where are you?", author: BEA, mentions: [] } as JsonObject, v: 1,
    } satisfies SessionEvent);
  });
  await act(async () => {
    applyEvent({
      id: `${sessionId}-4`, sessionId, seq: 4, time: start + 2 * 60_000 + 900,
      type: "person/message", data: { text: "On my way", author: ANN, mentions: [], clientOperationId: "op-1" } as JsonObject, v: 1,
    } satisfies SessionEvent);
    assert.deepEqual(getState().pendingPersonMessages, [], "the event retires the stand-in in the same store transition");
    chat.rerender();
  });
  assert.deepEqual(texts(), ["Hi", "Hello", "Where are you?", "On my way"], "one row, never two");
  const landed = bubbles()[3]!;
  assert.ok(landed === standIn, "the same DOM row: nothing remounts or enters again");
  assert.ok(!landed.classList.contains("is-sending"));
  assert.equal(landed.getAttribute("data-message-seq"), "4");
  await chat.unmount();
});

test("a failed send takes its bubble back", async () => {
  const sessionId = "failed-chat";
  const chat = await mount(sessionId, [[0, BEA, "Hi"]]);
  await act(async () => beginPendingPersonMessage({
    id: "op-2", sessionId, text: "Lost", attachments: [], mentions: [], author: { userId: ANN.userId }, time: start + 60_000,
  }));
  assert.equal(chat.host.querySelectorAll(".msg.person-message").length, 2);
  await act(async () => endPendingPersonMessage("op-2"));
  assert.equal(chat.host.querySelectorAll(".msg.person-message").length, 1);
  await chat.unmount();
});
