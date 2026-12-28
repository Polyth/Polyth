// An agent's conversation: the sessions it talked in, where the person's next
// message goes, and the composer that sends it — mounted for real.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { SessionProjection } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  File: dom.File,
  getComputedStyle: (elt: Element) =>
    (dom as unknown as { getComputedStyle(el: Element): CSSStyleDeclaration }).getComputedStyle(elt),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => { callback(0); return 1; },
});
Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { activateProject, applyProjectUpsert, beginProjectListRequest, getState, publishProjectList, setSessions } = await import("../../../apps/web/src/store.ts");
const { answerStanding } = await import("./fakeStanding.ts");
const { default: AgentsPage } = await import("../widgets/AgentsPage.tsx");
const { default: AgentSessionChip, AgentPageBack } = await import("../widgets/AgentSessionChip.tsx");
const { agentConversations } = await import("../widgets/agentThreads.ts");
const { resetAgentStreams } = await import("../widgets/agentStanding.ts");
const { parseAgentReport } = await import("../src/agentReport.ts");

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function mounted(component: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(component); await delay(20); });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

const response = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  setter.call(field, value);
  field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const now = Date.now();
const run = (over: Partial<ScheduleRunDto> & { runId: string; ago: number }): ScheduleRunDto => {
  const { ago, ...rest } = over;
  return { startedAt: now - ago, finishedAt: now - ago + 2 * MIN, status: "ok", trigger: "schedule", ...rest };
};

/** A fresh agent: every wake gets its own session; the person's replies go on
 *  in the session they answer. */
function watcher(over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto {
  return {
    id: "agent-w", projectId: "pr-home", title: "Watcher", prompt: "Watch the services.", kind: "every", everyMinutes: 60,
    enabled: true, createdAt: 1, updatedAt: 1, nextRunAt: null, runs: 3, target: { mode: "new-session-per-run" },
    seenAt: now, history: [], ...over,
  };
}

test("the agent's conversations are its sessions, newest first, with their runs", () => {
  const list = agentConversations(watcher({
    history: [
      { runId: "r3", startedAt: now - MIN, status: "running", sessionId: "s-b" },
      run({ runId: "r2", ago: 20 * MIN, sessionId: "s-b" }),
      run({ runId: "r1", ago: 3 * HOUR, sessionId: "s-a" }),
      { runId: "r0", startedAt: now - 4 * HOUR, finishedAt: now - 4 * HOUR, status: "skipped" },
    ],
  }));
  assert.deepEqual(list.map((item) => [item.sessionId, item.runs, item.live]), [["s-b", 2, true], ["s-a", 1, false]]);

  const named = agentConversations(watcher({
    history: [
      run({ runId: "r2", ago: 10 * MIN, trigger: "manual", input: "Why?\nShort, please", sessionId: "s-b", continued: true }),
      run({ runId: "r1", ago: 30 * MIN, sessionId: "s-b", headline: "Disk 91%" }),
      run({ runId: "r0", ago: HOUR, trigger: "manual", input: "\n  Check the backups  \nthen the logs", sessionId: "s-a" }),
      run({ runId: "q", ago: 2 * HOUR, sessionId: "s-q", signal: "quiet" }),
    ],
  }));
  assert.deepEqual(named.map((item) => item.topic), ["Disk 91%", "Check the backups", undefined],
    "a conversation is named by what it began with: the first headline or the person's first line");
});

test("a conversation's time names its day once", async () => {
  const { conversationWhen } = await import("../widgets/agentConversationsMenu.ts");
  const { getLocale } = await import("../../../apps/web/src/i18n/index.ts");
  const morning = new Date(now);
  morning.setDate(morning.getDate() - 3);
  morning.setHours(8, 20, 0, 0);
  const at = morning.getTime();
  const dateOf = (when: number) => new Date(when).toLocaleDateString(getLocale(), { day: "numeric", month: "short" });
  const count = (text: string, part: string) => text.split(part).length - 1;
  const range = conversationWhen({ startedAt: at, lastAt: at + 3 * HOUR }, now);
  assert.equal(count(range, dateOf(at)), 1, `one date in "${range}"`);
  assert.equal(conversationWhen({ startedAt: at, lastAt: at }, now).includes("–"), false, "a single run has no range");
  const nextDay = at + 24 * HOUR;
  const across = conversationWhen({ startedAt: at, lastAt: nextDay }, now);
  assert.ok(count(across, dateOf(at)) === 1 && count(across, dateOf(nextDay)) === 1, `a range across days names both: "${across}"`);
});

// ---- mounted ---------------------------------------------------------------------------

function resetRegistry(): void {
  resetAgentStreams();
  publishProjectList(beginProjectListRequest(), []);
  activateProject(null);
  applyProjectUpsert({ id: "pr-home", name: "Home", path: "/tmp/pr-home", createdAt: 1 });
  activateProject("pr-home");
}

function fakeServer(tasks: ScheduleTaskDto[]) {
  const writes: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const standing = await answerStanding(tasks, input, now);
    if (standing) return standing;
    if (url === "/api/schedule" || url.startsWith("/api/schedule?")) return response({ tasks, loopErrors: [] });
    if (url === "/api/schedule/sources") return response([]);
    if (url.startsWith("/api/files/stat")) {
      const path = new URL(url, "http://x").searchParams.get("path") ?? "";
      return response({ path, kind: "file", size: 5, mime: "text/plain" });
    }
    writes.push({ url, method, body });
    if (url === "/api/files/upload") return response({ ok: true });
    const task = tasks.find((item) => url.includes(`/${item.id}/`)) ?? tasks[0]!;
    if (url.endsWith("/stop")) return response({ stopped: 1 });
    if (url.endsWith("/seen")) { task.seenAt = Math.max(task.seenAt ?? 0, Number(body.at ?? 0)); return response(task); }
    if (url.endsWith("/feedback")) {
      const id = /runs\/([^/]+)\/feedback/.exec(url)?.[1];
      const target = task.history?.find((run) => run.runId === id);
      if (target) target.feedback = body.verdict === null ? undefined : { verdict: body.verdict as "up" | "down", ...(body.note ? { note: String(body.note) } : {}), at: Date.now(), delivered: false };
      return response(task);
    }
    if (url.endsWith("/next-wake")) {
      const notes = task.nextWake ?? [];
      task.nextWake = [...notes, { id: `note-${notes.length + 1}`, text: String(body.text ?? ""), at: Date.now(), by: "user" as const }];
      return response(task);
    }
    if (url.includes("/next-wake/")) {
      const id = url.split("/next-wake/")[1]!;
      task.nextWake = (task.nextWake ?? []).filter((note) => note.id !== id);
      return response(task);
    }
    if (url.endsWith("/pause") || url.endsWith("/resume")) { task.enabled = url.endsWith("/resume"); return response(task); }
    if (url.endsWith("/run")) return response(task);
    // As the server settles a request: on the run that asked it.
    const need = /\/runs\/([^/]+)\/needs\/(\d+)$/.exec(url);
    if (need) {
      const asked = task.history?.find((run) => run.runId === need[1])?.needs?.[Number(need[2])];
      if (asked) {
        if (body.done) asked.done = { at: Date.now(), by: "user", ...(body.answer ? { answer: body.answer as "yes" | "no" } : {}) };
        else delete asked.done;
      }
      return response(task);
    }
    return response({});
  }) as typeof fetch;
  return writes;
}

function fakeHost(projections: Record<string, Partial<SessionProjection>> = {}) {
  const opened: Array<{ pageId: string; resource: string | null }> = [];
  const sessions: string[] = [];
  const withBack: string[] = [];
  const host = {
    ui: { Slot: () => null },
    store: { subscribe: () => () => {}, getSnapshot: () => ({ activePage: null }) },
    navigation: {
      openPage: (pageId: string, resource?: string | null) => { opened.push({ pageId, resource: resource ?? null }); return true; },
      closePage: () => {},
    },
    conversation: { openSession: async (id: string, options?: { back?: boolean }) => { sessions.push(id); if (options?.back) withBack.push(id); } },
    sessions: {
      get: (id: string) => projections[id] as SessionProjection | undefined,
      subscribe: () => () => {},
    },
  } as unknown as WebPackageHost;
  return { host, opened, sessions, withBack };
}

const answered = () => watcher({
  history: [
    run({ runId: "r2", ago: 30 * MIN, trigger: "manual", input: "Is the disk fine?", sessionId: "s-b", continued: true, headline: "It is" }),
    run({ runId: "r1", ago: HOUR, sessionId: "s-b", signal: "alert", headline: "Disk 91%" }),
  ],
  followUp: { sessionId: "s-b", at: now - 28 * MIN, until: now + 7 * HOUR },
});

/** One line of an open menu. */
const menuLine = (name: RegExp) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => name.test(item.textContent ?? ""))!;

test("nobody is asked where a message goes; a clean start is chosen behind the three dots, shown above the field and taken once", async () => {
  resetRegistry();
  localStorage.clear();
  const writes = fakeServer([answered()]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(150); });
  const chip = () => view.container.querySelector(".standing-compose .composer-mode-chip");
  const say = async (words: string) => {
    await act(async () => { typeInto(view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!, words); await delay(0); });
    await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(30); });
    return writes.filter((write) => write.url.endsWith("/run")).at(-1)!.body;
  };
  assert.equal(chip(), null);
  const usual = await say("And now?");
  assert.equal(usual.input, "And now?");
  assert.equal(usual.continuation, undefined, "the message carries no choice");
  assert.match(String(usual.clientId), /\S+/, "the browser submission id goes with the words");

  await act(async () => { view.container.querySelector<HTMLButtonElement>(".standing-more-sign")!.click(); await delay(10); });
  const anew = [...view.container.querySelectorAll<HTMLButtonElement>(".agent-act")].find((button) => button.textContent === "New conversation")!;
  await act(async () => { anew.click(); await delay(30); });
  assert.match(chip()?.textContent ?? "", /clean slate/);
  const fresh = await say("Something else");
  assert.equal(fresh.continuation, "new");
  assert.equal(chip(), null, "the next message is the agent's call again");
  await view.unmount();
});

test("words kept for the next check start nothing, take no files, and wait in the field's chip until sent", async () => {
  resetRegistry();
  localStorage.clear();
  const writes = fakeServer([answered()]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(150); });
  await act(async () => { view.container.querySelector<HTMLButtonElement>(".standing-compose .composer-add-trigger")!.click(); await delay(10); });
  await act(async () => { menuLine(/With the next check/).click(); await delay(30); });
  assert.match(view.container.querySelector(".standing-compose .composer-mode-chip")?.textContent ?? "", /next check/);
  await act(async () => { view.container.querySelector<HTMLButtonElement>(".standing-compose .composer-add-trigger")!.click(); await delay(10); });
  assert.equal(menuLine(/Files/).getAttribute("aria-disabled"), "true");
  assert.match(document.querySelector(".add-menu-attach-note")!.textContent ?? "", /only be sent now/, "and why is said where they are picked");
  await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await delay(10); });
  const box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  await act(async () => { typeInto(box, "Look at the backups too"); await delay(0); });
  await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(60); });
  assert.equal(writes.some((write) => write.url.endsWith("/run")), false, "nothing runs now");
  assert.equal(writes.find((write) => /next-wake/.test(write.url))?.body.text, "Look at the backups too");
  assert.equal(view.container.querySelector(".standing-compose .composer-mode-chip"), null);
  await view.unmount();
});
/** Select a run of text inside one element of the stream, as a mouse drag does. */
async function selectIn(element: Element, start: number, end: number): Promise<void> {
  const walker = document.createTreeWalker(element, 4);
  let text: Node | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if ((node.textContent ?? "").length >= end) { text = node; break; }
  }
  if (!text) throw new Error("no text to select in " + element.outerHTML);
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, end);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => {
    const pointerDown = new window.MouseEvent("pointerdown", { bubbles: true }) as unknown as Event;
    Object.defineProperty(pointerDown, "pointerType", { value: "mouse" });
    element.dispatchEvent(pointerDown);
    document.dispatchEvent(new window.Event("selectionchange") as unknown as Event);
    document.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }) as unknown as Event);
    await delay(20);
  });
}

test("text selected in the conversation is quoted into this agent's composer", async () => {
  resetRegistry();
  localStorage.clear();
  const writes = fakeServer([answered()]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(150); });
  const box = () => view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  const toolbar = () => [...document.querySelectorAll<HTMLButtonElement>(".selection-menu button")];
  const said = view.container.querySelector(".standing-you .bubble")!;
  assert.match(said.textContent ?? "", /Is the disk fine\?/);
  await selectIn(said, 7, 11);
  assert.ok(toolbar().some((button) => /Quote/.test(button.textContent ?? "")), toolbar().map((b) => b.textContent).join(" | "));
  await act(async () => { toolbar().find((button) => /Quote/.test(button.textContent ?? ""))!.click(); await delay(20); });
  assert.match(box().value, /^> disk/);
  assert.equal(document.querySelector(".selection-menu"), null, "the toolbar leaves with the selection");
  await act(async () => { typeInto(box(), `${box().value}\n\nWhat about memory?`); await delay(0); });
  await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(30); });
  const sent = writes.find((write) => write.url.endsWith("/run"))!.body;
  assert.match(String(sent.input), /^> disk/);
  assert.match(String(sent.input), /What about memory\?/);
  await view.unmount();
});
test("an agent with one fixed place to talk quotes selection without starting a new chat", async () => {
  resetRegistry();
  localStorage.clear();
  fakeServer([{ ...answered(), conversations: "auto" }]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(150); });
  await selectIn(view.container.querySelector(".standing-you .bubble")!, 7, 11);
  const items = [...document.querySelectorAll<HTMLButtonElement>(".selection-menu button")].map((button) => button.textContent ?? "");
  assert.ok(items.some((text) => /Quote/.test(text)));
  assert.ok(!items.some((text) => /New chat|New conversation/.test(text)));
  await act(async () => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new window.Event("selectionchange") as unknown as Event); });
  await view.unmount();
});
test("files pasted into the box are uploaded to the inbox and sent with the words", async () => {
  resetRegistry();
  localStorage.clear();
  const writes = fakeServer([answered()]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(30); });
  const box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  const file = new window.File(["hello"], "notes.txt", { type: "text/plain" }) as unknown as File;
  const paste = new window.Event("paste", { bubbles: true, cancelable: true }) as unknown as Event & { clipboardData: unknown };
  Object.defineProperty(paste, "clipboardData", { value: { files: [file], getData: () => "" } });
  await act(async () => { box.dispatchEvent(paste); await delay(40); });
  const upload = writes.find((write) => write.url === "/api/files/upload")!;
  assert.match(String(upload.body.path), /^_inbox\/.+-notes\.txt$/);
  assert.match(view.container.querySelector(".standing-compose .composer-tray")?.textContent ?? "", /notes\.txt/, "the file shows as a pill");
  await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(30); });
  const sent = writes.find((write) => write.url.endsWith("/run"))!;
  const files = sent.body.attachments as Array<{ name: string; path: string; kind: string }>;
  assert.equal(sent.body.input, undefined, "a message may be files alone");
  assert.deepEqual(files.map((item) => [item.name, item.kind]), [["notes.txt", "file"]]);
  assert.equal(files[0]!.path, upload.body.path);
  await view.unmount();
});

test("a long paste goes as a text file, so the box never holds more than the agent keeps", async () => {
  resetRegistry();
  localStorage.clear();
  const writes = fakeServer([answered()]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(30); });
  const box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  assert.equal(box.maxLength, 8_000);
  const log = Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n");
  const paste = new window.Event("paste", { bubbles: true, cancelable: true }) as unknown as Event & { clipboardData: unknown };
  Object.defineProperty(paste, "clipboardData", { value: { files: [], getData: (kind: string) => kind === "text/plain" ? log : "" } });
  await act(async () => { box.dispatchEvent(paste); await delay(40); });
  assert.equal(paste.defaultPrevented, true);
  const upload = writes.find((write) => write.url === "/api/files/upload")!;
  assert.match(String(upload.body.path), /^_inbox\/.+-pasted-context\.txt$/);
  assert.equal(box.value, "", "the words went into the file, not the box");
  await view.unmount();
});

test("the box keeps its draft per agent, and ↑ in an empty box brings back the last message", async () => {
  resetRegistry();
  localStorage.clear();
  fakeServer([answered()]);
  const { host } = fakeHost();
  let view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(30); });
  let box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  await act(async () => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }) as unknown as Event); await delay(0); });
  assert.equal(box.value, "Is the disk fine?");
  await act(async () => { typeInto(box, "Half a thought"); await delay(0); });
  await view.unmount();
  view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(30); });
  box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  assert.equal(box.value, "Half a thought", "the unsent words wait for the person");
  await view.unmount();
});

/** One message of the agent: its bubble with the line that belongs to it. */
const turnWith = (root: ParentNode, words: string): HTMLElement =>
  [...root.querySelectorAll<HTMLElement>(".standing-turn")].find((turn) => turn.textContent?.includes(words))!;

/** Everything about one message: its last sign opens it. */
async function openAbout(turn: HTMLElement): Promise<HTMLElement> {
  await act(async () => { turn.querySelector<HTMLButtonElement>('button[aria-label="Details"]')!.click(); await delay(20); });
  const about = document.querySelector<HTMLElement>(".standing-about")!;
  assert.ok(about, "the message's own surface opens");
  return about;
}

test("nothing in the box crosses to another agent, and a refused message stays on its own agent", async () => {
  resetRegistry();
  localStorage.clear();
  const first = answered();
  const second = watcher({ id: "agent-x", title: "Other", history: [] });
  let refuse!: () => void;
  const refused = new Promise<void>((resolve) => { refuse = resolve; });
  fakeServer([first, second]);
  const serve = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/schedule/agent-w/run") {
      await refused;
      return response({ error: "busy" }, 409);
    }
    return serve(input, init);
  }) as typeof fetch;
  const { host } = fakeHost();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(AgentsPage, { host, resource: "agent-w" })); await delay(100); });
  const box = () => container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  await act(async () => { typeInto(box(), "Hello A"); await delay(0); });
  await act(async () => { container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(30); });
  assert.equal(box().value, "", "the box empties while the server admits it");

  await act(async () => { root.render(createElement(AgentsPage, { host, resource: "agent-x" })); await delay(100); });
  assert.equal(box().value, "");
  const send = container.querySelector<HTMLButtonElement>(".standing-compose .send")!;
  assert.notEqual(send.getAttribute("aria-busy"), "true", "the other agent's send is not shown as in flight here");

  await act(async () => { refuse(); await delay(200); });
  assert.equal(container.querySelectorAll(".standing-you").length, 0, "the other agent has no copy of the refused words");
  await act(async () => { root.render(createElement(AgentsPage, { host, resource: "agent-w" })); await delay(100); });
  assert.match([...container.querySelectorAll(".standing-you")].map((el) => el.textContent).join(" "), /Hello A/,
    "the refused words wait on their own agent, with a way to try again");
  assert.match(container.querySelector('.standing-under-line[data-side="you"]')?.textContent ?? "", /not sent/);
  await act(async () => { root.unmount(); });
  container.remove();
});
test("a wake script's note says what woke the agent; raw event lines stay out of the stream", async () => {
  resetRegistry();
  localStorage.clear();
  const task = watcher({
    history: [run({
      runId: "e1", ago: 10 * MIN, trigger: "event", note: "db-2 disk at 93%", events: ["Monitoring: memory-high"],
      sessionId: "s-e", signal: "alert", headline: "Disk almost full",
    })],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(150); });
  assert.equal(view.container.querySelectorAll(".standing-you").length, 0);
  const about = await openAbout(turnWith(view.container, "Disk almost full"));
  assert.match(about.textContent ?? "", /Wake script: db-2 disk at 93%/);
  assert.ok(!document.body.textContent?.includes("Monitoring: memory-high"), "no raw event line in the report");
  await view.unmount();
});
test("a message the waiting run cannot carry stays in the stream with why in the person's words", async () => {
  resetRegistry();
  localStorage.clear();
  fakeServer([answered()]);
  const serve = globalThis.fetch;
  const refusals = [
    { error: "payload-too-large", message: "Your messages waiting for this agent would pass 8000 characters together." },
    { error: "conflict", message: "A one-off run of this loop's file version waits for the run in progress." },
  ];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/schedule/agent-w/run") {
      const body = refusals.shift()!;
      return response(body, body.error === "conflict" ? 409 : 413);
    }
    return serve(input, init);
  }) as typeof fetch;
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(100); });
  const box = () => view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  const said = () => [...view.container.querySelectorAll(".standing-you")].map((el) => el.textContent ?? "").join(" ");
  await act(async () => { typeInto(box(), "And the backups?"); await delay(0); });
  await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(100); });
  assert.match(view.container.querySelector('.standing-under-line[data-side="you"]')?.textContent ?? "", /not sent/);
  assert.match(said(), /And the backups\?/);
  assert.equal(getState().uiError, "Too much already waits for the next run. Send this once it has started.");
  await act(async () => { typeInto(box(), "And the backups?"); await delay(0); });
  await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(100); });
  assert.equal(getState().uiError, "A one-off run of this version waits for the current run. Send your message once it has started.");
  await view.unmount();
});
test("while the agent works, its step shows at the end of the stream, a message waits for it, and Stop ends it", async () => {
  resetRegistry();
  localStorage.clear();
  const task = answered();
  task.history = [{
    runId: "r3", startedAt: now - 70_000, status: "running", trigger: "manual", input: "Check the logs", sessionId: "s-b", continued: true,
    activity: { kind: "tool", tool: "Bash", input: { command: "journalctl -u polyth --since today" }, at: now - 2_000 }, steps: 4,
  }, ...task.history!];
  const writes = fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(200); });
  const live = view.container.querySelector(".standing-later")!;
  assert.ok(live?.querySelector(".standing-busy"), "the run at work shows at the end of the stream");
  assert.ok(live.querySelector('.standing-work > .standing-busy ~ button[aria-label="Stop"]') !== null, "Stop stands in the line of what it does, beside its bubble");
  assert.equal(live.querySelectorAll(".standing-under-line").length, 0, "and no second line under it");
  assert.match(live.textContent ?? "", /journalctl|Shell|Bash/, "the step reads as the chat's live line");
  assert.ok(view.container.querySelector(".standing-mark[data-working]"), "its glyph has the travelling arc");
  assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /^Working…$/);
  // Send is Stop while it works, as in a chat, and Send again for words: said
  // now, they wait for the run.
  const compose = view.container.querySelector(".standing-compose")!;
  assert.equal(compose.querySelector(".composer-stop-primary")?.getAttribute("aria-label"), "Stop the current response");
  assert.equal(compose.querySelector(".send"), null);
  const box = compose.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => { typeInto(box, "And the disk?"); await delay(0); });
  assert.equal(compose.querySelector<HTMLButtonElement>(".send")?.disabled, false);
  assert.equal(compose.querySelector(".composer-stop-primary"), null);
  await act(async () => { typeInto(box, ""); await delay(0); });
  await act(async () => { [...live.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label") === "Stop")!.click(); await delay(30); });
  assert.ok(writes.some((write) => write.url.endsWith("/stop")), "Stop in the live line stops the run");
  await view.unmount();
});
test("what waits for the person stands in the report that asked; its details tell how the work went", async () => {
  resetRegistry();
  localStorage.clear();
  const daysAgo = (days: number) => {
    const at = new Date(now);
    at.setDate(at.getDate() - days);
    at.setHours(1, 0, 0, 0);
    return now - at.getTime();
  };
  const task = watcher({
    seenAt: now,
    history: [
      run({
        runId: "r3", ago: 70 * MIN, finishedAt: now - 12 * MIN, sessionId: "s-3", signal: "update",
        headline: "devel fixed; 2 PRs merged", summary: "Security is clear and devel is green.\n\n| PR | Result |\n| - | - |\n| #31 | merged |",
        needs: [
          { text: "Electron 45 · PR #32", kind: "decision", detail: "waits for your smoke test", url: "https://github.com/acme/app/pull/32" },
          { text: "Rotate the deploy key", url: "javascript:alert(1)" },
        ],
        timeline: [
          { at: now - 68 * MIN, text: "CI on devel is red." },
          { at: now - 60 * MIN, text: "CI on devel", kind: "wait", until: now - 39 * MIN },
        ],
        remembered: ["the user owns PR #32"],
      }),
      run({ runId: "r2", ago: daysAgo(2), sessionId: "s-2", signal: "alert", headline: "Apple agreement expired" }),
      run({ runId: "r1", ago: daysAgo(3), sessionId: "s-1", signal: "quiet", headline: "Nothing new" }),
    ],
  });
  fakeServer([task]);
  const { host, sessions, withBack } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(200); });
  const feed = view.container.querySelector(".standing-scroll")!;
  const latest = turnWith(feed, "devel fixed");
  assert.equal(latest.querySelector(".standing-headline")!.textContent, "devel fixed; 2 PRs merged");
  // What waits for the person stands where it was asked.
  const block = feed.querySelector<HTMLElement>('[data-run="r3"]')!;
  assert.match(block.textContent ?? "", /Electron 45 · PR #32.*waits for your smoke test/s);
  assert.match(block.textContent ?? "", /Rotate the deploy key/);
  const links = [...block.querySelectorAll<HTMLAnchorElement>(".standing-ask a")];
  assert.equal(links.length, 1, "only a web link opens");
  assert.equal(links[0]!.href, "https://github.com/acme/app/pull/32");
  assert.equal(links[0]!.getAttribute("rel"), "noopener noreferrer");
  const answers = () => [...block.querySelectorAll<HTMLButtonElement>(".standing-reply")];
  assert.deepEqual(answers().map((button) => button.textContent), ["Go ahead", "Decline", "Done"], "each request has its own answers");
  assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /^Waiting for you \(2\): Electron 45 · PR #32/);
  await act(async () => { answers().at(-1)!.click(); await delay(50); });
  assert.match(block.textContent ?? "", /Rotate the deploy key/);
  assert.deepEqual(answers().map((button) => button.textContent), ["Go ahead", "Decline"], "what is done asks no more");

  const about = await openAbout(latest);
  const row = (words: RegExp) => [...about.querySelectorAll<HTMLButtonElement>("button.standing-about-line")].find((button) => words.test(button.textContent ?? ""))!;
  assert.doesNotMatch(about.textContent ?? "", /CI on devel is red/, "how the work went waits folded");
  assert.match(row(/Steps: 2/).textContent ?? "", /took 58 min/i, "how long it took and how it went are one line");
  await act(async () => { row(/Steps: 2/).click(); await delay(10); });
  await act(async () => { row(/Remembered: 1/).click(); await delay(10); });
  assert.match(about.textContent ?? "", /CI on devel is red\./);
  assert.match(about.textContent ?? "", /Waited 21 min: CI on devel/);
  assert.match(about.textContent ?? "", /the user owns PR #32/);
  assert.doesNotMatch(about.textContent ?? "", /tokens|\$|Usage/);
  await act(async () => { [...about.querySelectorAll<HTMLButtonElement>(".ui-menu-item")].find((button) => button.textContent === "Open full chat")!.click(); await delay(10); });
  assert.deepEqual(sessions, ["s-3"], "the report opens the run's session");
  assert.deepEqual(withBack, ["s-3"], "which leads back to this page");
  assert.equal(document.querySelector(".standing-about"), null, "and the details are put away");
  await view.unmount();
});
test("a run that waits for its background work says so, never a finished report", async () => {
  resetRegistry();
  localStorage.clear();
  const task = watcher({
    seenAt: now,
    history: [{
      runId: "r9", startedAt: now - 10 * MIN, status: "running", trigger: "schedule", sessionId: "s-9", steps: 12,
      activity: { kind: "text", text: "I'll write the report once CI finishes.", at: now - 8 * MIN },
      background: { since: now - 8 * MIN, tasks: ["CI on devel 0fd2ca9e5"] },
    }],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(200); });
  const live = view.container.querySelector(".standing-busy")!;
  assert.ok(live, "the run is still at work");
  assert.match(live.textContent ?? "", /CI on devel 0fd2ca9e5/);
  assert.equal(view.container.querySelectorAll(".standing-report").length, 0, "no report before it reports");
  assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /^Working…$/);
  await view.unmount();
});
test("the chats an agent names are links with the chat's title, in its words and in what it asks", async () => {
  resetRegistry();
  localStorage.clear();
  const fix = "79fe0324-6787-4b1e-9c55-1d2e3f4a5b6c";
  setSessions("pr-home", [{ id: fix, projectId: "pr-home", title: "Fix rounding at checkout", status: "idle", createdAt: 1, updatedAt: 1 }]);
  const report = parseAgentReport([
    "Session `79fe0324` on `polyth/isolate/79fe03246787` is ready.",
    `Needs you: Review the diff and merge — the checks pass — [@Fix rounding](polyth://session/${fix})`,
    `Remember: [@Fix rounding](polyth://session/${fix}) waits for a review`,
    "Report: update — 79fe0324 is ready",
  ].join("\n"));
  fakeServer([watcher({
    seenAt: now,
    history: [run({
      runId: "r3", ago: HOUR, sessionId: "s-3", signal: "update", summary: report.body,
      headline: report.headline!, needs: report.needs, remembered: report.remember,
    })],
  })]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-w" }));
  await act(async () => { await delay(200); });
  const names = (root: ParentNode) => [...root.querySelectorAll("a.chat-mention")].map((chip) => chip.textContent);
  const feed = view.container.querySelector(".standing-scroll")!;
  assert.equal(feed.querySelector(".standing-headline")!.textContent, "Fix rounding at checkout is ready");
  const block = feed.querySelector<HTMLElement>('[data-run="r3"]')!;
  assert.match(block.textContent ?? "", /Session Fix rounding at checkout on polyth\/isolate\/79fe03246787 is ready\./, "a branch is a branch");
  const ask = block.querySelector(".standing-ask")!;
  assert.deepEqual([...ask.children].map((line) => line.textContent), ["Needs you", "Review the diff and merge", "the checks pass", "Fix rounding at checkout"]);
  assert.deepEqual(names(ask), ["Fix rounding at checkout"]);
  const about = await openAbout(turnWith(feed, "is ready"));
  const remembered = [...about.querySelectorAll<HTMLButtonElement>("button.standing-about-line")].find((button) => /Remembered: 1/.test(button.textContent ?? ""))!;
  await act(async () => { remembered.click(); await delay(10); });
  assert.match(about.textContent ?? "", /Fix rounding at checkout waits for a review/);
  assert.deepEqual(names(about), ["Fix rounding at checkout"]);
  await view.unmount();
  setSessions("pr-home", []);
});
test("a chat opened from an agent's page leads Back to that agent; the list of agents by its own name", async () => {
  resetRegistry();
  fakeServer([answered()]);
  let backs = 0;
  const back = (resource: string | null, presentation: "bar" | "island") => mounted(createElement(AgentPageBack, { resource, presentation, onBack: () => { backs += 1; } }));
  const agent = await back("agent-w", "bar");
  await act(async () => { await delay(30); });
  const button = agent.container.querySelector<HTMLButtonElement>(".session-back--bar")!;
  assert.equal(button.getAttribute("aria-label"), "Back to Watcher");
  assert.ok(button.querySelector(".agent-mark"));
  await act(async () => { button.click(); });
  assert.equal(backs, 1, "the host shows the page as it was");
  await agent.unmount();
  const phone = await back("agent-w", "island");
  assert.equal(phone.container.querySelector(".session-back--island")?.getAttribute("aria-label"), "Back to Watcher");
  await phone.unmount();
  // The list, or an agent that is no more.
  for (const resource of [null, "agent-gone"]) {
    const home = await back(resource, "bar");
    assert.equal(home.container.querySelector(".session-back")?.getAttribute("aria-label"), "Back to Agents");
    await home.unmount();
  }
});
test("an agent's session opened in Chat leads its header with Back to the agent; an ordinary chat shows nothing", async () => {
  resetRegistry();
  fakeServer([answered()]);
  const { host, opened } = fakeHost({ "s-b": { id: "s-b", purpose: "agent" }, "chat-1": { id: "chat-1" } });
  const agentSession = await mounted(createElement(AgentSessionChip, { host, sessionId: "s-b" }));
  await act(async () => { await delay(30); });
  const back = agentSession.container.querySelector<HTMLButtonElement>(".session-back.agent-chip")!;
  assert.ok(back, "the host's Back control, not a package look-alike");
  assert.match(back.textContent ?? "", /Watcher/);
  assert.equal(back.getAttribute("aria-label"), "Back to Watcher");
  assert.ok(back.querySelector(".agent-mark"), "the agent's mark rides in the Back");
  await act(async () => { back.click(); await delay(10); });
  assert.deepEqual(opened.at(-1), { pageId: "agents", resource: "agent-w" }, "the way back to the agent");
  await agentSession.unmount();
  const phone = await mounted(createElement(AgentSessionChip, { host, sessionId: "s-b", presentation: "island" }));
  await act(async () => { await delay(30); });
  const island = phone.container.querySelector<HTMLButtonElement>(".session-back--island")!;
  assert.equal(island.getAttribute("aria-label"), "Back to Watcher");
  await phone.unmount();
  const ordinary = await mounted(createElement(AgentSessionChip, { host, sessionId: "chat-1" }));
  await act(async () => { await delay(30); });
  assert.equal(ordinary.container.innerHTML, "");
  await ordinary.unmount();
});
