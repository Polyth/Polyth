// The agent's talk as one conversation: where a run went on in a new session a
// quiet divider says so and opens what the earlier one came to, and an agent
// that manages its conversations itself has no control for them.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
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
  Event: dom.Event,
  getComputedStyle: (elt: Element) =>
    (dom as unknown as { getComputedStyle(el: Element): CSSStyleDeclaration }).getComputedStyle(elt),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (callback: FrameRequestCallback) => { callback(0); return 1; } });
Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { activateProject, applyProjectUpsert, beginProjectListRequest, publishProjectList } = await import("../../../apps/web/src/store.ts");
const { default: AgentScreen } = await import("../widgets/AgentScreen.tsx");
const { resetAgentStreams } = await import("../widgets/agentStanding.ts");
const { answerStanding } = await import("./fakeStanding.ts");

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const response = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const MIN = 60_000;
const HOUR = 60 * MIN;
const now = Date.now();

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

function resetRegistry(): void {
  localStorage.clear();
  resetAgentStreams();
  publishProjectList(beginProjectListRequest(), []);
  activateProject(null);
  applyProjectUpsert({ id: "pr-home", name: "Home", path: "/tmp/pr-home", createdAt: 1 });
  activateProject("pr-home");
}

const run = (over: Partial<ScheduleRunDto> & { runId: string; ago: number }): ScheduleRunDto => {
  const { ago, ...rest } = over;
  return { startedAt: now - ago, finishedAt: now - ago + 2 * MIN, status: "ok", trigger: "schedule", ...rest };
};

function agent(over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto {
  return {
    id: "agent-standing", projectId: "pr-home", title: "Stock keeper", prompt: "Check stock every morning.",
    kind: "every", everyMinutes: 60, enabled: true, createdAt: 1, updatedAt: 1, nextRunAt: now + 2 * HOUR,
    runs: 4, target: { mode: "dedicated-session" }, seenAt: now, icon: "chart", color: "blue",
    history: [], ...over,
  };
}

function fakeServer(tasks: ScheduleTaskDto[], options: {
  archives?: Readonly<Record<string, import("../src/runArchive.ts").RunArchive>>;
  run?: (body: Record<string, unknown>) => Promise<Response> | Response;
  upload?: boolean;
  /** What `/api/files/read` and `/api/files/session-edits` say of the one file there is. */
  file?: { content: string; edits: Array<{ time: number; input: Record<string, unknown> }> };
} = {}) {
  const writes: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const standing = await answerStanding(tasks, input, now, options.archives);
    if (standing) return standing;
    if (url === "/api/schedule" || url.startsWith("/api/schedule?")) return response({ tasks, loopErrors: [] });
    if (url === "/api/schedule/sources") return response([]);
    if (options.upload && url.startsWith("/api/files/stat")) {
      const path = new URL(url, "http://x").searchParams.get("path") ?? "";
      return response({ path, kind: "file", size: 5, mime: "text/plain" });
    }
    if (options.file && url.startsWith("/api/files/read")) return response({ path: "", content: options.file.content, truncated: false });
    if (options.file && url.startsWith("/api/files/session-edits")) return response({ sources: [{
      sessionId: "s1", viewer: true, cursor: 9, calls: options.file.edits.map((edit, seq) => ({ callId: `c${seq}`, seq, tool: "edit", changedFiles: [], ...edit })),
    }] });
    writes.push({ url, method, body });
    if (url === "/api/files/upload") return response({ ok: true });
    const task = tasks.find((item) => url.includes(`/${item.id}/`)) ?? tasks[0]!;
    if (url.endsWith("/run")) return options.run ? options.run(body) : response(task);
    if (url.endsWith("/stop")) return response({ stopped: 1 });
    if (url.includes("/duties/") && method === "DELETE") { task.duties = task.duties?.filter((duty) => !url.endsWith(`/${duty.id}`)); return response(task); }
    if (url.endsWith("/seen")) { task.seenAt = Math.max(task.seenAt ?? 0, Number(body.at ?? 0)); return response(task); }
    if (url.endsWith("/feedback")) {
      const id = /runs\/([^/]+)\/feedback/.exec(url)?.[1];
      const target = task.history?.find((item) => item.runId === id);
      if (target) target.feedback = body.verdict === null ? undefined : { verdict: body.verdict as "up" | "down", ...(body.note ? { note: String(body.note) } : {}), at: Date.now(), delivered: false };
      return response(task);
    }
    if (url.endsWith("/queued")) { task.queued = []; delete task.queuedHeld; return response(task); }
    if (url.includes("/queued/")) {
      const id = decodeURIComponent(url.split("/queued/")[1]!);
      const waits = task.queued?.find((message) => message.id === id);
      if (!waits) return response({ error: "already-read", code: "already-read", message: "The agent is reading it already" }, 409);
      if (method === "DELETE") task.queued = task.queued!.filter((message) => message !== waits); else waits.text = String(body.text);
      return response(task);
    }
    if (url.endsWith("/next-wake")) {
      const notes = task.nextWake ?? [];
      task.nextWake = [...notes, { id: `note-${notes.length + 1}`, text: String(body.text ?? ""), at: Date.now(), by: "user" as const }];
      return response(task);
    }
    if (url.includes("/next-wake/")) {
      const id = decodeURIComponent(url.split("/next-wake/")[1]!);
      task.nextWake = (task.nextWake ?? []).filter((note) => note.id !== id);
      return response(task);
    }
    if (url.endsWith("/pause") || url.endsWith("/resume")) { task.enabled = url.endsWith("/resume"); task.updatedAt = Date.now(); return response(task); }
    const need = /\/runs\/([^/]+)\/needs\/(\d+)$/.exec(url);
    if (need) {
      const asked = task.history?.find((item) => item.runId === need[1])?.needs?.[Number(need[2])];
      if (asked) {
        if (body.done) asked.done = { at: Date.now(), by: "user", ...(body.answer ? { answer: body.answer as "yes" | "no" } : {}) };
        else delete asked.done;
      }
      return response(task);
    }
    if (url.endsWith("/context")) return response({
      mode: "rolling", rotateAt: 0.6, whenFull: "new-session", session: null,
      layers: { charter: 100, journal: 20, wake: 10 },
      cache: { telemetry: "unknown", runs: [], ttlMs: null, lastActivityAt: null },
      warm: { reason: "not-rolling", pings24h: 0 },
    });
    return response({});
  }) as typeof fetch;
  return writes;
}

function fakeHost() {
  const sessions: string[] = [];
  const host = {
    ui: { Slot: () => null },
    store: { subscribe: () => () => {}, getSnapshot: () => ({ activePage: null }) },
    navigation: { openPage: () => true, closePage: () => {}, openResource: () => {}, openSettingsPage: () => {} },
    conversation: { openSession: async (id: string) => { sessions.push(id); } },
    sessions: { get: () => undefined, subscribe: () => () => {} },
  } as unknown as WebPackageHost;
  return { host, sessions };
}

const { segmentBreaks } = await import("../widgets/agentThreads.ts");

const buttons = (root: ParentNode, name: RegExp): HTMLButtonElement[] =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].filter((button) => name.test(button.getAttribute("aria-label") ?? button.textContent ?? ""));
const dividers = (root: ParentNode): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>(".agent-break-button")];

const talk = (): ScheduleRunDto[] => [
  run({ runId: "c", ago: 1 * HOUR, sessionId: "s3", fresh: "topic-changed", input: "Now the invoices.", headline: "Invoices checked." }),
  run({ runId: "b", ago: 2 * HOUR, sessionId: "s2", fresh: "idle", input: "Still there?", headline: "Still on it." }),
  run({ runId: "a", ago: 3 * HOUR, sessionId: "s1", input: "Count the stock.", headline: "Stock counted." }),
];

test("a break stands where a run went on in another session, with why", () => {
  assert.deepEqual(segmentBreaks([
    run({ runId: "a", ago: 3 * HOUR, sessionId: "s1" }), run({ runId: "check", ago: 2 * HOUR, sessionId: "s9", light: true }), run({ runId: "b", ago: HOUR, sessionId: "s1" }),
  ]), [], "a light check runs beside the talk and does not break it");
  assert.deepEqual(segmentBreaks([run({ runId: "a", ago: 2 * HOUR, sessionId: "s1" }), run({ runId: "b", ago: HOUR, sessionId: "s1" })]), []);
  assert.deepEqual(segmentBreaks(talk()), [
    { beforeRunId: "b", sessionId: "s2", previousSessionId: "s1", reason: "time" },
    { beforeRunId: "c", sessionId: "s3", previousSessionId: "s2", reason: "topic" },
  ]);
  const why = (over: Partial<ScheduleRunDto>) => segmentBreaks([run({ runId: "a", ago: 2 * HOUR, sessionId: "s1" }), run({ runId: "b", ago: HOUR, sessionId: "s2", ...over })])[0]!.reason;
  assert.equal(why({ rotated: "context-full" }), "size");
  assert.equal(why({ fresh: "compacted" }), "size");
  assert.equal(why({ rotated: "instructions-changed" }), "instructions");
  assert.equal(why({ fresh: "asked" }), "asked");
  assert.equal(why({ fresh: "closed" }), "asked");
  assert.equal(why({ fresh: "unavailable" }), undefined);
});

test("a run that shows nothing lends its reason to the next one that does, and a return to an older session says so", () => {
  const runs = [
    run({ runId: "a", ago: 4 * HOUR, sessionId: "s1" }),
    run({ runId: "q", ago: 3 * HOUR, sessionId: "s2", rotated: "idle" }),
    run({ runId: "b", ago: 2 * HOUR, sessionId: "s2" }),
    run({ runId: "c", ago: HOUR, sessionId: "s1" }),
  ];
  assert.deepEqual(segmentBreaks(runs, (item) => item.runId !== "q"), [
    { beforeRunId: "b", sessionId: "s2", previousSessionId: "s1", reason: "time" },
    { beforeRunId: "c", sessionId: "s1", previousSessionId: "s2", returned: true },
  ]);
});

async function page(task: ScheduleTaskDto, segments: (url: string) => Response | undefined = () => undefined) {
  resetRegistry();
  const writes = fakeServer([task]);
  const served = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/memory/segments")) {
      asked.push(url);
      const answer = segments(url);
      if (answer) return answer;
    }
    return served(input, init);
  }) as typeof fetch;
  const host = fakeHost().host;
  const view = await mounted(createElement(AgentScreen, { agent: task, host, busy: false, setBusy: () => {}, settings: (slots: { actions?: ReactNode }) => slots.actions, onDismissError: () => {} } as never));
  await act(async () => { await delay(60); });
  return { ...view, asked, writes };
}

const press = async (button: HTMLElement) => { await act(async () => { button.click(); await delay(30); }); };

test("turns of several sessions read as one talk, and a divider opens what the earlier one came to", async () => {
  const task = agent({ history: talk() });
  const view = await page(task, () => response({ total: 2, items: [
    { sessionId: "s2", openedAt: 2, state: "summarised", summary: "Followed up on the order.", threads: [], runs: 1 },
    { sessionId: "s1", openedAt: 1, state: "closed", threads: [], runs: 1 },
  ] }));
  const words = view.container.textContent!;
  assert.ok(words.indexOf("Stock counted.") < words.indexOf("Still on it.") && words.indexOf("Still on it.") < words.indexOf("Invoices checked."));
  const [first, second, ...more] = dividers(view.container);
  assert.equal(more.length, 0);
  assert.match(first!.textContent!, /Continued in a new conversation/);
  assert.equal(first!.getAttribute("aria-expanded"), "false");
  assert.match(first!.title, /long pause/);
  assert.match(document.getElementById(first!.getAttribute("aria-describedby")!)!.textContent!, /long pause/);
  assert.equal(view.asked.length, 0, "nothing is fetched before it is opened");
  await press(second!);
  assert.equal(second!.getAttribute("aria-expanded"), "true");
  assert.match(view.asked[0]!, /\/api\/schedule\/agent-standing\/memory\/segments\?/);
  assert.match(view.container.textContent!, /Followed up on the order\./);
  await press(second!);
  assert.doesNotMatch(view.container.textContent!, /Followed up on the order\./);
  await press(first!);
  assert.match(view.container.textContent!, /The summary isn’t ready yet\./);
  await view.unmount();
});

test("a conversation with no summary says so, and a summary that fails to load says that", async () => {
  let fails = true;
  const view = await page(agent({ history: talk() }), () => (fails ? response({ error: "x" }, 500) : response({ total: 0, items: [] })));
  const [first] = dividers(view.container);
  await press(first!);
  assert.match(view.container.textContent!, /couldn’t be loaded/);
  fails = false;
  await press(first!);
  await press(first!);
  assert.match(view.container.textContent!, /There is no summary of that conversation\./);
  assert.match(view.container.textContent!, /Stock counted\./, "the runs stay");
  await view.unmount();
});

const controls = async (conversations: "auto" | "manual") => {
  const task = agent({ history: talk(), conversations, followUp: { sessionId: "s3" } });
  const view = await page(task);
  // What can be done with a message stands behind its details.
  const turn = [...view.container.querySelectorAll<HTMLElement>(".standing-turn")].find((item) => item.textContent?.includes("Stock counted."))!;
  await press(buttons(turn, /^Details$/)[0]!);
  const reply = buttons(document.querySelector(".standing-about")!, /Continue this conversation/).length;
  await press(view.container.querySelector<HTMLElement>(".standing-more-sign")!);
  const acts = [...view.container.querySelectorAll(".agent-act")].map((button) => button.textContent);
  assert.ok(acts.includes("Run"), acts.join());
  const fresh = acts.includes("New conversation");
  await view.unmount();
  document.body.innerHTML = "";
  return { reply, fresh };
};

test("an automatic agent has no control for its conversations; a manual one keeps them", async () => {
  const manual = await controls("manual");
  assert.ok(manual.reply > 0 && manual.fresh);
  assert.deepEqual(await controls("auto"), { reply: 0, fresh: false });
  const history = talk();
  const { conversationMenuEntries } = await import("../widgets/agentConversationsMenu.ts");
  assert.equal(conversationMenuEntries(fakeHost().host, agent({ history, conversations: "manual" })).length, 1);
  assert.equal(conversationMenuEntries(fakeHost().host, agent({ history, conversations: "auto" })).length, 0);
});

test("a new draft shows the automatic mode it will be saved with, and a stored or copied agent keeps its own", async () => {
  const { draftFromTask, draftToInput, emptyDraft } = await import("../widgets/agentModel.ts");
  assert.equal(emptyDraft("pr-home").conversations, "auto");
  assert.equal(draftToInput(emptyDraft("pr-home"), true).conversations, "auto");
  assert.equal(draftToInput({ ...emptyDraft("pr-home"), conversations: "manual" }, true).conversations, "manual");
  const stored = draftFromTask(agent(), "en");
  assert.equal(stored.conversations, "manual");
  assert.equal(draftToInput(stored, false).conversations, "manual");
});

test("the divider stands before the first entry of the run, and asks for its one conversation", async () => {
  const history = talk();
  history[1] = run({ runId: "b", ago: 2 * HOUR, sessionId: "s2", fresh: "idle", headline: "Still on it.", letters: [
    { id: "l1", at: now - 2 * HOUR, subject: "Order ten bags", to: ["supplier@example.com"], body: "Please send ten.", status: "sent" },
  ] as never });
  const view = await page(agent({ history }), () => response({ total: 0, items: [] }));
  const words = view.container.textContent!;
  const first = dividers(view.container)[0]!;
  assert.ok(words.indexOf("Order ten bags") > -1);
  const letter = [...view.container.querySelectorAll("*")].find((element) => element.childElementCount === 0 && element.textContent!.includes("Order ten bags"))!;
  assert.ok(first.compareDocumentPosition(letter) & 4, "the divider comes before the letter");
  await press(first);
  assert.match(view.asked[0]!, /memory\/segments\?sessionId=s1$/);
  await view.unmount();
});
