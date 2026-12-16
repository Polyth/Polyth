// The mounted composer and a pasted chat id: "Copy session ID" pasted into
// another chat is written as `@Title`, drawn as a mention, remembered with the
// draft and sent as the link token. In a chat other people read only the
// server's own list decides; a paste that is a document is left alone. A chat
// row dragged from the navigator and dropped on the composer is that paste.
// Assertions compare strings/booleans only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage as unknown as Storage,
  HTMLElement: dom.HTMLElement,
  HTMLTextAreaElement: (dom as unknown as { HTMLTextAreaElement: typeof HTMLTextAreaElement }).HTMLTextAreaElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.matchMedia = () => ({
  matches: false, media: "", onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  dispatchEvent() { return false; },
});

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Composer } = await import("../src/components/Composer.tsx");
const { api } = await import("@polyth/session/web-api");
const { activateProject, activateSession, clearNewSessionDraft, seedSessionCache, setModels, startNewSession } = await import("../src/store.ts");
const { loadChatMentions } = await import("../src/drafts.ts");
const { expandChatMentions } = await import("../src/composer/chatMentionDraft.ts");
const { QUOTE_MIRROR_ATTR } = await import("../src/components/input/quoteMirror.ts");
const { SESSION_MIME, SESSION_MOVE_MIME } = await import("../src/dnd.ts");

const TAX = "4e5ec855-28a1-4e3f-b3a3-28b86aa486e8";
const BILL = "9b2f6c1e-7d34-4c58-a1e9-3f0b5d7c2a46";
const ELSEWHERE = "c7a1d9e2-5b3f-4e60-9a84-1d2c3b4a5f67";
const NONE = "11111111-2222-4333-8444-555555555555";
const PROJECT = "paste-project";

interface Flow {
  input: HTMLTextAreaElement;
  /** Paste as a browser does: the handler may take it, or the text lands as written. */
  paste(text: string): Promise<boolean>;
  /** Drag a navigator chat row over the composer, then drop it there. */
  drop(sessionId: string): Promise<{ taken: boolean; hint: string; effect: string }>;
  type(text: string): Promise<void>;
  key(key: string): Promise<void>;
  settle(): Promise<void>;
  requests: string[];
  mentions(): string[];
  wire(): string;
}

async function composer(sessionId: string | null, options: {
  shared?: boolean;
  /** A new chat: who is in it as soon as it exists (`GET /api/sharing/new-chat`). */
  inside?: Array<{ userId: string; name: string; access: string }>;
  /** What the server's own `@` list for this chat holds. */
  offered?: Array<{ sessionId: string; title: string }>;
  /** Chats of other projects the reader can open. */
  readable?: Record<string, string>;
  /** The server's answers about chats wait for this, as a slow network would. */
  held?: Promise<void>;
}, run: (flow: Flow) => Promise<void>): Promise<void> {
  const requests: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalSaveDraft = api.saveDraft;
  const originalGetSession = api.getSession;
  api.saveDraft = (async () => ({ draftUpdatedAt: 2 })) as typeof api.saveDraft;
  api.getSession = (async (id: string) => {
    requests.push(`getSession:${id}`);
    await options.held;
    const title = options.readable?.[id];
    if (title === undefined) throw Object.assign(new Error("not found"), { status: 404 });
    return { id, projectId: "another-project", title, status: "idle", createdAt: 1, updatedAt: 1 };
  }) as typeof api.getSession;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requests.push(new URL(url, "http://127.0.0.1:4400").pathname);
    if (url.includes("/chat-mention-candidates")) await options.held;
    if (url.includes("/api/sharing/new-chat")) await options.held;
    const reply = url.includes("/chat-mention-candidates")
      ? { items: (options.offered ?? []).map((chat) => ({ ...chat, updatedAt: 5 })) }
      : url.includes("/api/sharing/new-chat") ? { people: [], inside: options.inside ?? [], action: "none", levels: [], visibilities: [] }
      : url.includes("/mention-candidates") ? { items: [] }
        : url.includes("/api/sessions/summaries") ? { sessions: [], complete: true, revision: 1 }
        : url.includes("/queue") || url.includes("/api/files/search") ? [] : {};
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  activateProject(PROJECT);
  setModels([{ providerID: "test", modelID: "model", name: "Test model", connected: true }]);
  const row = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id, projectId: PROJECT, title, status: "idle" as const, createdAt: 1, updatedAt: 1, draft: "", draftUpdatedAt: 1,
    sharing: { visibility: "private", access: "manage", shared: false } as never, ...extra,
  });
  seedSessionCache(row(TAX, "Tax rounding bug"));
  seedSessionCache(row(BILL, "Billing export"));
  if (sessionId) {
    seedSessionCache(row(sessionId, "Here", options.shared
      ? { sharing: { visibility: "space", access: "manage", shared: true } as never }
      : {}));
    activateSession(sessionId);
  } else {
    startNewSession(PROJECT);
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  };
  try {
    await act(async () => { root.render(createElement(Composer)); });
    const input = host.querySelector<HTMLTextAreaElement>("textarea[data-composer-input]");
    assert.ok(input);
    const typeNow = (text: string) => {
      const at = input.selectionStart ?? input.value.length;
      input.value = input.value.slice(0, at) + text + input.value.slice(input.selectionEnd ?? at);
      input.setSelectionRange(at + text.length, at + text.length);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const type = async (text: string) => { await act(async () => { typeNow(text); }); };
    const key = async (key: string) => {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
    };
    await run({
      input,
      requests,
      settle,
      type,
      key,
      paste: async (text) => {
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { files: [], getData: (kind: string) => kind === "text/plain" ? text : "" } });
        await act(async () => {
          input.dispatchEvent(event);
          // What the browser does when nothing took the paste, in the same
          // task: no answer from the server can arrive before the text lands.
          if (!event.defaultPrevented) typeNow(text);
        });
        return event.defaultPrevented;
      },
      drop: async (dragged) => {
        // A row carries the chat for the split view and for a move; like a
        // browser, the payload is readable on the drop alone.
        const drag = (type: string) => {
          const data: Record<string, string> = { [SESSION_MIME]: dragged, [SESSION_MOVE_MIME]: dragged };
          const event = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(event, "dataTransfer", { value: {
            types: Object.keys(data), files: [], items: [], effectAllowed: "linkMove", dropEffect: "none",
            getData: (kind: string) => (type === "drop" ? data[kind] ?? "" : ""),
          } });
          return event as Event & { dataTransfer: { dropEffect: string } };
        };
        const over = drag("dragover");
        await act(async () => { input.dispatchEvent(over); });
        const hint = host.querySelector(".composer-drop-title")?.textContent ?? "";
        const dropped = drag("drop");
        await act(async () => { input.dispatchEvent(dropped); });
        return { taken: over.defaultPrevented && dropped.defaultPrevented, hint, effect: over.dataTransfer.dropEffect };
      },
      mentions: () => loadChatMentions(sessionId).map((ref) => `${ref.label}=${ref.sessionId}`),
      wire: () => expandChatMentions(input.value, loadChatMentions(sessionId)),
    });
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    // A new chat's draft belongs to its project: the next test starts clean.
    if (!sessionId) clearNewSessionDraft(PROJECT);
    globalThis.fetch = originalFetch;
    api.saveDraft = originalSaveDraft;
    api.getSession = originalGetSession;
  }
}

test("a pasted chat id is written as @Title at once, drawn as a mention and sent as the link token", async () => {
  await composer("paste-own", {}, async (flow) => {
    await flow.type("look at ");
    assert.equal(await flow.paste(`${TAX}\n`), true, "the composer takes the paste");
    assert.equal(flow.input.value, "look at @Tax rounding bug ", "no request stands between the paste and the title");
    assert.deepEqual(flow.mentions(), [`Tax rounding bug=${TAX}`]);
    assert.equal(flow.wire(), `look at [@Tax rounding bug](polyth://session/${TAX}) `);
    assert.equal(flow.input.hasAttribute(QUOTE_MIRROR_ATTR), true, "the field draws it through its text layer");
    const layer = flow.input.parentElement!.querySelector(".quote-mirror");
    assert.equal(layer?.querySelector(".quote-mirror-mention")?.textContent, "@Tax rounding bug");
    assert.deepEqual(flow.requests.filter((url) => url.includes("chat-mention-candidates") || url.startsWith("getSession")), []);

    // A link and an address of the app name the same chat; two ids, two mentions.
    await flow.type("and ");
    assert.equal(await flow.paste(`polyth://session/${BILL}, https://polyth.example/p/${PROJECT}/s/${TAX}`), true);
    assert.equal(flow.input.value, "look at @Tax rounding bug and @Billing export, @Tax rounding bug ");
    assert.equal(flow.wire(), `look at [@Tax rounding bug](polyth://session/${TAX}) and [@Billing export](polyth://session/${BILL}), [@Tax rounding bug](polyth://session/${TAX}) `);

    // Editing a label away drops its link, exactly as for a picked chat.
    await act(async () => {
      flow.input.value = "look at @Tax rounding bu and @Billing export, @Tax rounding bug ";
      flow.input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.deepEqual(flow.mentions(), [`Tax rounding bug=${TAX}`, `Billing export=${BILL}`], "one link per label that still stands");
    assert.equal(flow.wire(), `look at @Tax rounding bu and [@Billing export](polyth://session/${BILL}), [@Tax rounding bug](polyth://session/${TAX}) `);
  });
});

test("a chat's browser address is pasted as the same mention a copied id makes", async () => {
  await composer("paste-url", {}, async (flow) => {
    await flow.type("see ");
    assert.equal(await flow.paste(`http://127.0.0.1:4400/p/${PROJECT}/s/${TAX}`), true, "the address bar of a chat");
    assert.equal(flow.input.value, "see @Tax rounding bug ");
    assert.deepEqual(flow.mentions(), [`Tax rounding bug=${TAX}`]);
    assert.equal(flow.wire(), `see [@Tax rounding bug](polyth://session/${TAX}) `);
    // A chat window's address carries its role; a project without a chat segment is no chat.
    await flow.type("and ");
    assert.equal(await flow.paste(`http://127.0.0.1:4400/p/${PROJECT}/s/${BILL}?window=chat`), true);
    assert.equal(flow.input.value, "see @Tax rounding bug and @Billing export ");
    assert.equal(await flow.paste(`http://127.0.0.1:4400/p/${PROJECT}`), false, "a project, not a chat");
  });
});

test("a linked mention is one object to Backspace, Delete and the arrows", async () => {
  await composer("paste-keys", {}, async (flow) => {
    const label = "@Tax rounding bug";
    const start = 4;
    const end = start + label.length;
    await flow.type("see ");
    assert.equal(await flow.paste(TAX), true);
    assert.equal(flow.input.value, "see @Tax rounding bug ");
    // ArrowLeft at the pill's right edge jumps over it whole; ArrowRight back.
    await act(async () => { flow.input.setSelectionRange(end, end); });
    await flow.key("ArrowLeft");
    assert.deepEqual([flow.input.selectionStart, flow.input.selectionEnd], [start, start]);
    await flow.key("ArrowRight");
    assert.deepEqual([flow.input.selectionStart, flow.input.selectionEnd], [end, end]);
    // ArrowRight from inside the pill steps to its end, not one letter on.
    await act(async () => { flow.input.setSelectionRange(start + 4, start + 4); });
    await flow.key("ArrowRight");
    assert.equal(flow.input.selectionStart, end);
    // Backspace at that edge removes the whole pill (and closes the gap it left).
    await flow.key("Backspace");
    assert.equal(flow.input.value, "see ");
    assert.deepEqual(flow.mentions(), [], "the link goes with the pill");
    // Delete at the pill's left edge does the same.
    assert.equal(await flow.paste(TAX), true);
    await flow.type("and ");
    assert.equal(flow.input.value, "see @Tax rounding bug and ");
    await act(async () => { flow.input.setSelectionRange(start, start); });
    await flow.key("Delete");
    assert.equal(flow.input.value, "see and ");
    assert.deepEqual(flow.mentions(), [], "both pills are gone");
  });
});

test("this chat's own id, an unknown id and a document are pasted as written", async () => {
  const SELF = "0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b";
  await composer(SELF, {}, async (flow) => {
    assert.equal(await flow.paste(SELF), false, "a chat does not mention itself");
    await flow.type(" ");
    assert.equal(await flow.paste(`see ${TAX} for details`), false, "a sentence that holds an id is a document");
    await flow.type(" ");
    assert.equal(await flow.paste(NONE), false, "a UUID that is no chat");
    await flow.settle();
    assert.equal(flow.input.value, `${SELF} see ${TAX} for details ${NONE}`);
    assert.deepEqual(flow.mentions(), []);
    assert.equal(flow.input.hasAttribute(QUOTE_MIRROR_ATTR), false);
    assert.equal(flow.requests.includes(`getSession:${SELF}`), false, "a chat already in the list is not read again");
  });
});

test("a new chat links a pasted id once it is known that only its author will read it", async () => {
  const server = gate();
  await composer(null, { held: server.held }, async (flow) => {
    assert.equal(await flow.paste(TAX), false, "who will read the chat is not known yet");
    assert.equal(flow.input.value, TAX);
    server.open();
    await flow.settle();
    assert.equal(flow.input.value, "@Tax rounding bug ", "nobody else is in it: the author's own chat may be named, with room for the next word");
    assert.equal(expandChatMentions(flow.input.value, loadChatMentions(null)), `[@Tax rounding bug](polyth://session/${TAX}) `, "saved beside the new chat's draft");
    // The answer is kept: the next paste is immediate, and typing continues
    // after the space the mention left.
    await flow.type("and ");
    assert.equal(await flow.paste(BILL), true);
    assert.equal(flow.input.value, "@Tax rounding bug and @Billing export ");
  });
});

test("a new chat other people are in from the start keeps the id as written", async () => {
  await composer(null, { inside: [{ userId: "u-bob", name: "Bob", access: "collaborate" }] }, async (flow) => {
    assert.equal(await flow.paste(TAX), false);
    await flow.settle();
    assert.equal(flow.input.value, TAX, "the title of the author's chat is not written into a chat others will read");
    assert.deepEqual(loadChatMentions(null), []);
  });
});

test("an id typed as an argument keeps its characters", async () => {
  await composer("paste-code", {}, async (flow) => {
    await flow.type("!cat /tmp/");
    assert.equal(await flow.paste(TAX), false, "a shell command");
    assert.equal(flow.input.value, `!cat /tmp/${TAX}`);
    await act(async () => { flow.input.value = ""; flow.input.dispatchEvent(new Event("input", { bubbles: true })); });
    await flow.type('run `tool --session ');
    assert.equal(await flow.paste(TAX), false, "inline code");
    await flow.type('` with {"id":"');
    assert.equal(await flow.paste(TAX), false, "a quoted string");
    await flow.settle();
    assert.deepEqual(flow.mentions(), []);
  });
});

/** A gate the test opens when the server may answer. */
function gate(): { held: Promise<void>; open(): void } {
  let open = () => {};
  const held = new Promise<void>((resolve) => { open = resolve; });
  return { held, open };
}

test("a chat of another project is confirmed by one read as the reader, then swapped in place", async () => {
  const server = gate();
  await composer("paste-elsewhere", { readable: { [ELSEWHERE]: "Shop sync" }, held: server.held }, async (flow) => {
    await flow.type("compare with ");
    assert.equal(await flow.paste(ELSEWHERE), false, "not in the list: pasted as written first");
    assert.equal(flow.input.value, `compare with ${ELSEWHERE}`);
    await flow.type(" please");
    server.open();
    await flow.settle();
    assert.equal(flow.input.value, "compare with @Shop sync please", "swapped where it stood, typing kept");
    assert.deepEqual(flow.mentions(), [`Shop sync=${ELSEWHERE}`]);
    assert.equal(flow.requests.filter((url) => url === `getSession:${ELSEWHERE}`).length, 1);
  });
});

test("in a chat other people read, only what the server offers for it is linked", async () => {
  // The reader's own list holds both chats, but only one is open to everyone here.
  const server = gate();
  await composer("paste-shared", {
    shared: true, offered: [{ sessionId: BILL, title: "Billing export" }], readable: { [ELSEWHERE]: "Shop sync" }, held: server.held,
  }, async (flow) => {
    assert.equal(await flow.paste(`${TAX} ${BILL} ${ELSEWHERE}`), false, "nothing is assumed from the reader's own list");
    assert.equal(flow.input.value, `${TAX} ${BILL} ${ELSEWHERE}`);
    server.open();
    await flow.settle();
    assert.equal(flow.input.value, `${TAX} @Billing export ${ELSEWHERE}`, "a chat not everyone here can open keeps its id, title untold");
    assert.deepEqual(flow.mentions(), [`Billing export=${BILL}`]);
    assert.equal(flow.requests.some((url) => url.startsWith("getSession:")), false, "the reader's own reach is not asked here");
    // The list is known now: the next paste of an offered chat is immediate.
    await flow.type(" ");
    assert.equal(await flow.paste(BILL), true);
    assert.equal(flow.input.value, `${TAX} @Billing export ${ELSEWHERE} @Billing export `);
  });
});

test("a chat row dropped on the composer is written as @Title, as its pasted id would be", async () => {
  await composer("drop-own", {}, async (flow) => {
    await flow.type("compare with");
    const first = await flow.drop(TAX);
    assert.equal(first.taken, true, "the composer takes the drop, not the split view around it");
    assert.equal(first.hint, "Drop to mention this chat");
    assert.equal(first.effect, "link", "the row allows link or move: the composer asks for link");
    assert.equal(flow.input.value, "compare with @Tax rounding bug ", "kept apart from the word before it, room for the next");
    assert.deepEqual(flow.mentions(), [`Tax rounding bug=${TAX}`]);
    assert.equal(flow.wire(), `compare with [@Tax rounding bug](polyth://session/${TAX}) `);
    assert.equal(document.activeElement === flow.input, true, "typing goes on in the field");
    assert.deepEqual(flow.requests.filter((url) => url.includes("chat-mention-candidates") || url.startsWith("getSession")), []);
    // At the caret, wherever the person left it.
    await act(async () => { flow.input.setSelectionRange(0, 0); });
    await flow.drop(BILL);
    assert.equal(flow.input.value, "@Billing export compare with @Tax rounding bug ");
    assert.equal(flow.wire(), `[@Billing export](polyth://session/${BILL}) compare with [@Tax rounding bug](polyth://session/${TAX}) `);
  });
});

test("a dropped chat the composer may not name yet waits for the server, and this chat's own row writes nothing", async () => {
  const SELF = "5d6c7b8a-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
  const server = gate();
  await composer(SELF, { readable: { [ELSEWHERE]: "Shop sync" }, held: server.held }, async (flow) => {
    assert.equal((await flow.drop(SELF)).taken, true);
    assert.equal(flow.input.value, "", "a chat does not mention itself");
    await flow.type("see");
    await flow.drop(ELSEWHERE);
    assert.equal(flow.input.value, `see ${ELSEWHERE} `, "the id first, a word of its own");
    server.open();
    await flow.settle();
    assert.equal(flow.input.value, "see @Shop sync ", "swapped where it stood");
    assert.deepEqual(flow.mentions(), [`Shop sync=${ELSEWHERE}`]);
  });
  await composer("drop-shared", { shared: true, offered: [{ sessionId: BILL, title: "Billing export" }] }, async (flow) => {
    await flow.drop(TAX);
    await flow.settle();
    assert.equal(flow.input.value, `${TAX} `, "a chat not everyone here can open keeps its id, title untold");
    assert.deepEqual(flow.mentions(), []);
  });
});
