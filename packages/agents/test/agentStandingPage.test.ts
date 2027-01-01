// The agent's page on the standing canvas, mounted for real: reports and
// details, ratings, needs, failures, paused and first days, views, side
// materials, the composer and what the stream remembers.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReactNode } from "react";
import type { SessionProjection } from "@polyth/contracts";
import type { AgentProposalDto, ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { SessionWorkAction, WebPackageHost } from "@polyth/web-sdk";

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
const { activateProject, applyProjectUpsert, beginProjectListRequest, getState, publishProjectList, setSessions } = await import("../../../apps/web/src/store.ts");
const { getUiSettings, setUiSettings } = await import("../../../apps/web/src/uiPrefs.ts");
const { default: AgentsPage } = await import("../widgets/AgentsPage.tsx");
const { default: AgentScreen } = await import("../widgets/AgentScreen.tsx");
const { api } = await import("@polyth/session/web-api");
const { agentStream, resetAgentStreams } = await import("../widgets/agentStanding.ts");
const { agentLive } = await import("../widgets/agentLive.ts");
const { dayLabel } = await import("../widgets/agentDates.ts");
const { agentsSnapshot, bindAgentsHost, putAgent, refreshAgents, requestAgentPage } = await import("../widgets/agentsStore.ts");
const { RunArchive } = await import("../src/runArchive.ts");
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

function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  setter.call(field, value);
  field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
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
  /** What cannot be saved just now. */
  refuse?: (url: string, method: string) => boolean;
  /** The chats the server lists as opened by the agent. */
  opened?: readonly SessionProjection[];
} = {}) {
  const writes: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const answered = new Map<string, AgentProposalDto>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const standing = await answerStanding(tasks, input, now, options.archives);
    if (standing) return standing;
    if (url === "/api/schedule" || url.startsWith("/api/schedule?")) return response({ tasks, loopErrors: [] });
    if (url === "/api/schedule/sources") return response([]);
    if (url.startsWith("/api/sessions/summaries")) return response({ sessions: options.opened ?? [], complete: true, revision: 1 });
    if (options.upload && url.startsWith("/api/files/stat")) {
      const path = new URL(url, "http://x").searchParams.get("path") ?? "";
      return response({ path, kind: "file", size: 5, mime: "text/plain" });
    }
    if (options.file && url.startsWith("/api/files/read")) return response({ path: "", content: options.file.content, truncated: false });
    if (options.file && url.startsWith("/api/files/session-edits")) return response({ sources: [{
      sessionId: "s1", viewer: true, cursor: 9, calls: options.file.edits.map((edit, seq) => ({ callId: `c${seq}`, seq, tool: "edit", changedFiles: [], ...edit })),
    }] });
    writes.push({ url, method, body });
    if (options.refuse?.(url, method)) return response({ error: "unavailable", message: "The server is away" }, 503);
    if (url === "/api/files/upload") return response({ ok: true });
    const task = tasks.find((item) => url.includes(`/${item.id}/`)) ?? tasks[0]!;
    if (url.endsWith("/run")) return options.run ? options.run(body) : response(task);
    if (url.endsWith("/stop")) return response({ stopped: 1 });
    if (url.endsWith("/duties")) { task.duties = [...task.duties ?? [], { id: `duty-${(task.duties?.length ?? 0) + 1}`, text: String(body.text), at: Date.now(), by: "user" as const }]; return response(task); }
    if (url.includes("/duties/")) {
      const on = (duty: { id: string }) => url.endsWith(`/${duty.id}`);
      task.duties = method === "DELETE" ? task.duties?.filter((duty) => !on(duty)) : task.duties?.map((duty) => (on(duty) ? { ...duty, text: String(body.text) } : duty));
      return response(task);
    }
    if (url.endsWith("/seen")) { task.seenAt = Math.max(task.seenAt ?? 0, Number(body.at ?? 0)); return response(task); }
    if (url.endsWith("/feedback")) {
      const id = /runs\/([^/]+)\/feedback/.exec(url)?.[1];
      const target = task.history?.find((item) => item.runId === id);
      if (target) target.feedback = body.verdict === null ? undefined : { verdict: body.verdict as "up" | "down", ...(body.note ? { note: String(body.note) } : {}), at: Date.now(), delivered: false };
      return response(task);
    }
    const proposal = /\/proposals\/([^/]+)$/.exec(url)?.[1];
    if (proposal) {
      const asked = answered.get(proposal) ?? task.proposals!.find(({ id }) => id === proposal)!;
      answered.set(proposal, asked);
      const left = (task.proposals ?? []).filter(({ id }) => id !== proposal);
      task.proposals = body.accepted === null ? [asked, ...left] : left;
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
      task.nextWake = method === "PATCH" ? (task.nextWake ?? []).map((note) => (note.id === id ? { ...note, text: String(body.text), by: "user" as const } : note)) : (task.nextWake ?? []).filter((note) => note.id !== id);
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

const buttonNamed = (root: ParentNode, name: string | RegExp): HTMLButtonElement | undefined =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => {
    const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
    return typeof name === "string" ? label.trim() === name : name.test(label);
  });

/** One message of the agent: its bubble with the line that belongs to it. */
const turnWith = (root: ParentNode, words: string): HTMLElement =>
  [...root.querySelectorAll<HTMLElement>(".standing-turn")].find((turn) => turn.textContent?.includes(words))!;

/** Everything about one message: its last sign opens it. */
async function openAbout(turn: HTMLElement): Promise<HTMLElement> {
  await act(async () => { buttonNamed(turn, "Details")!.click(); await delay(20); });
  const about = document.querySelector<HTMLElement>(".standing-about")!;
  assert.ok(about, "the message's own surface opens");
  return about;
}

const said = (root: ParentNode): string[] => [...root.querySelectorAll(".standing-you")].map((words) => words.textContent ?? "");
const statusOf = (root: ParentNode): string => root.querySelector(".standing-status")!.textContent ?? "";

test("a report stands whole in its bubble, a very long one shows its beginning, and checks without news come only when asked for", async () => {
  resetRegistry();
  const long = Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1} of the week.`).join("\n\n");
  const task = agent({
    history: [
      run({ runId: "r-short", ago: 10 * MIN, trigger: "manual", input: "Any mugs?", signal: "update", summary: "Yes, forty in stock." }),
      run({ runId: "r-report", ago: 30 * MIN, signal: "alert", headline: "Mugs run out Friday", summary: "Fourteen left.\n\nA delivery slips to Monday.\n\nEverything else lasts the month." }),
      run({ runId: "r-long", ago: 40 * MIN, signal: "update", headline: "The week", summary: long }),
      run({ runId: "r-q3", ago: 70 * MIN, signal: "quiet" }),
      run({ runId: "r-q2", ago: 80 * MIN, signal: "quiet" }),
      run({ runId: "r-q1", ago: 90 * MIN, signal: "quiet" }),
    ],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(150); });
  try {
    const report = turnWith(view.container, "Mugs run out Friday");
    assert.match(report.textContent ?? "", /Fourteen left\..*Monday\..*lasts the month\./s, "nothing of an ordinary report hides");
    assert.equal(report.querySelector(".standing-long"), null);
    assert.equal(report.querySelector(".standing-balloon")!.textContent!.includes("Stock keeper"), false, "its bubble does not repeat who speaks");

    const week = turnWith(view.container, "Paragraph 1 of the week.");
    assert.ok(week.querySelector(".standing-long[data-cut]"), "more than a screen shows its beginning");
    await act(async () => { buttonNamed(week, "Show all")!.click(); await delay(10); });
    assert.equal(week.querySelector(".standing-long[data-cut]"), null);
    assert.ok(buttonNamed(week, "Show less"));

    const short = turnWith(view.container, "forty in stock");
    assert.equal(short.querySelector(".standing-headline"), null, "a short answer in a talk has no headline");
    assert.ok(buttonNamed(short, "Useful"), "the last message keeps its line in sight");
    assert.equal(buttonNamed(report, "Useful"), undefined, "an earlier one keeps it for a tap or a pointer");

    assert.equal(view.container.querySelector(".standing-service"), null, "checks without news are not part of the talk");
    await openSettings(view.container);
    await openLook(view.container);
    const toggle = view.container.querySelector<HTMLButtonElement>('[data-part="view"] [role="switch"]')!;
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    await act(async () => { toggle.click(); await delay(20); });
    await pressIn(view.container, ".standing-more-sign");
    assert.deepEqual([...view.container.querySelectorAll(".standing-service")].map((line) => line.textContent), ["Checks: 3, nothing new"], "neighbours are one pale line");
    assert.equal(localStorage.getItem("polyth.agents.checks"), "1", "and the choice is remembered");
  } finally {
    await view.unmount();
  }
});

test("what the agent gives stands in its message; the details name every action and keep only what the message does not show", async () => {
  resetRegistry();
  const task = agent({
    history: [
      run({
        runId: "r1", ago: 20 * MIN, trigger: "manual", input: "What is new?", sessionId: "s1", signal: "update", summary: "A new version is out.",
        artifacts: [{ kind: "link", ref: "https://example.org/notes", title: "Release notes", source: "agent" }, { kind: "file", ref: "docs/stock.md", source: "auto" }],
      }),
    ],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(150); });
  try {
    const turn = turnWith(view.container, "A new version is out.");
    assert.equal(turn.querySelector<HTMLAnchorElement>(".standing-files a")!.href, "https://example.org/notes");
    const about = await openAbout(turn);
    assert.deepEqual([...about.querySelectorAll(".ui-menu-item")].map((row) => row.textContent), ["Continue this conversation", "Copy", "Open full chat"]);
    assert.doesNotMatch(about.textContent ?? "", /Release notes|Your message/);
    const files = [...about.querySelectorAll<HTMLButtonElement>("button.standing-about-line")].find((line) => /Materials: 1/.test(line.textContent ?? ""))!;
    await act(async () => { files.click(); await delay(10); });
    assert.match(about.textContent ?? "", /stock\.md/, "a file it only changed is told here alone");
  } finally { await view.unmount(); }
});

test("a finger held on a message is left to select its words; a tap and its dots open everything about it", async () => {
  resetRegistry();
  const task = agent({ history: [
    run({ runId: "r2", ago: 10 * MIN, trigger: "manual", input: "And cups?", sessionId: "s2", signal: "update", summary: "Cups are fine too." }),
    run({ runId: "r1", ago: 20 * MIN, trigger: "manual", input: "Any mugs?", sessionId: "s1", signal: "update", summary: "Yes, forty in stock." }),
  ] });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(150); });
  const media = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: (query: string) => ({ matches: query === "(pointer: coarse)", addEventListener() {}, removeEventListener() {} }) });
  const opened = (): number => document.querySelectorAll(".standing-about").length;
  const down = (node: Element, pointerType: string) => node.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType }) as unknown as Event);
  const up = (node: Element) => node.dispatchEvent(new dom.PointerEvent("pointerup", { bubbles: true, isPrimary: true }) as unknown as Event);
  const menu = (node: Element) => node.dispatchEvent(new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true }) as unknown as Event);
  try {
    const own = [...view.container.querySelectorAll<HTMLElement>(".standing-you")].find((words) => words.textContent?.includes("Any mugs?"))!;
    for (const words of [turnWith(view.container, "Yes, forty").querySelector<HTMLElement>(".standing-balloon")!, own]) {
      let left = false;
      await act(async () => { down(words, "touch"); await delay(520); left = menu(words); up(words); await delay(10); });
      assert.equal(opened(), 0, "nothing covers the words");
      assert.equal(left, true, "Android's own long press is not refused");
    }
    // The person's words have no sign of their own until a tap: it must lead to the same surface.
    await act(async () => { down(own, "touch"); up(own); own.click(); await delay(10); });
    const line = own.parentElement!.querySelector<HTMLElement>('.standing-under-line[data-side="you"]')!;
    await act(async () => { buttonNamed(line, "Details")!.click(); await delay(10); });
    assert.equal(opened(), 1);
    assert.ok(buttonNamed(document.querySelector(".standing-about")!, "Copy"));
    await act(async () => { buttonNamed(line, "Details")!.click(); await delay(10); });
    assert.equal(opened(), 0);
    let left = true;
    await act(async () => { down(own, "mouse"); left = menu(own); await delay(10); });
    assert.equal(left, false);
    assert.equal(opened(), 1, "the second button opens it at once");
  } finally {
    if (media) Object.defineProperty(globalThis, "matchMedia", media); else delete (globalThis as { matchMedia?: unknown }).matchMedia;
    await view.unmount();
  }
});

test("the whole session opens over the conversation from the sign under a message, and goes back into it", async () => {
  resetRegistry();
  const task = agent({ history: [
    run({ runId: "r2", ago: 10 * MIN, trigger: "manual", input: "And cups?", sessionId: "s2", signal: "update", summary: "Cups are fine too." }),
    run({ runId: "r1", ago: 20 * MIN, trigger: "manual", input: "Any mugs?", signal: "update", summary: "Yes, forty in stock." }),
  ] });
  fakeServer([task]);
  const kept = { getEvents: api.getEvents, getSession: api.getSession };
  const read: string[] = [];
  api.getEvents = (async (id: string) => {
    read.push(id);
    return [{ id: "e1", sessionId: id, seq: 1, time: now - 10 * MIN, type: "user/message", data: { text: "And cups, step by step?" }, v: 1 }];
  }) as unknown as typeof api.getEvents;
  api.getSession = (async () => { throw Object.assign(new Error("not found"), { status: 404 }); }) as typeof api.getSession;
  const { host, sessions } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(150); });
  const peek = () => view.container.querySelector<HTMLElement>(".standing-peek");
  const sign = () => buttonNamed(turnWith(view.container, "Cups are fine"), "Whole session")!;
  try {
    assert.equal(buttonNamed(turnWith(view.container, "Yes, forty"), "Whole session"), undefined, "a run without a session has no such sign");
    await act(async () => { sign().click(); await delay(20); });
    assert.equal(peek()!.dataset.phase, "grows");
    assert.ok(view.container.querySelector(".standing-body")!.hasAttribute("inert"), "the conversation under it is out of reach");
    await act(async () => { await delay(560); });
    assert.equal(peek()!.dataset.phase, "open");
    assert.ok(read.includes("s2"));
    assert.match(peek()!.querySelector(".timeline")!.textContent ?? "", /And cups, step by step/);
    await act(async () => { buttonNamed(peek()!, "Close")!.click(); await delay(20); });
    assert.equal(peek()!.dataset.phase, "leaves");
    await act(async () => { await delay(380); });
    assert.equal(peek(), null);
    assert.equal(view.container.querySelector(".standing-body")!.hasAttribute("inert"), false);

    await act(async () => { sign().click(); await delay(560); });
    await act(async () => { buttonNamed(peek()!, "Open as an ordinary session")!.click(); await delay(200); });
    assert.deepEqual(sessions, ["s2"]);
  } finally {
    await view.unmount();
    Object.assign(api, kept);
  }
});

test("useful only fills; not useful asks in the stream and a typed answer is the note, not a message", async () => {
  resetRegistry();
  const task = agent({
    history: [
      run({ runId: "r1", ago: 20 * MIN, signal: "update", headline: "Stock is fine", summary: "Nothing runs out this week." }),
      run({ runId: "r2", ago: 40 * MIN, signal: "update", headline: "Delivery late", summary: "The pottery delivery moved." }),
      run({ runId: "r3", ago: 60 * MIN, signal: "update", headline: "Posters low", summary: "Six posters left." }),
    ],
  });
  const writes = fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(150); });
  try {
    const up = turnWith(view.container, "Stock is fine");
    await act(async () => { buttonNamed(up, "Useful")!.click(); await delay(50); });
    assert.equal(buttonNamed(up, "Useful")!.getAttribute("aria-pressed"), "true", "the thumb fills");
    assert.equal(view.container.querySelector(".standing-replies"), null, "useful asks nothing");
    assert.equal(writes.find((write) => write.url.endsWith("/runs/r1/feedback"))!.body.verdict, "up");

    const newest = await openAbout(up);
    assert.equal(buttonNamed(newest, "Useful"), undefined, "a thumb that stands under the message is not said twice");
    await act(async () => { buttonNamed(up, "Details")!.click(); await delay(20); });
    const first = await openAbout(turnWith(view.container, "Delivery late"));
    await act(async () => { buttonNamed(first, "Not useful")!.click(); await delay(50); });
    assert.equal(document.querySelector(".standing-about"), null, "a chosen sign puts the surface away");
    assert.ok(turnWith(view.container, "What should change?"), "it asks in its own bubble");
    const offered = () => [...view.container.querySelectorAll<HTMLButtonElement>(".standing-reply")];
    assert.deepEqual(offered().map((button) => button.textContent), ["Shorter", "Only when there’s news", "Less often", "Nothing"]);
    assert.match(view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!.placeholder, /Say what should change/);

    const box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
    await act(async () => { typeInto(box, "Send only when stock runs out"); await delay(0); });
    await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(80); });
    assert.equal(writes.some((write) => write.url.endsWith("/run")), false, "the note starts no run");
    const noteWrite = writes.filter((write) => write.url.endsWith("/runs/r2/feedback")).at(-1)!;
    assert.deepEqual(noteWrite.body, { verdict: "down", note: "Send only when stock runs out" });
    assert.deepEqual(said(view.container), ["Send only when stock runs out"], "the note stands as the person's words");
    assert.match(view.container.querySelector('[data-run="r2"]')!.textContent ?? "", /I’ll take that into account/);
    assert.equal(offered().length, 0, "the question closes after the note");
    assert.equal(box.value, "");

    const third = await openAbout(turnWith(view.container, "Posters low"));
    await act(async () => { buttonNamed(third, "Not useful")!.click(); await delay(50); });
    await act(async () => { offered().find((button) => button.textContent === "Shorter")!.click(); await delay(80); });
    assert.deepEqual(writes.filter((write) => write.url.endsWith("/runs/r3/feedback")).at(-1)!.body, { verdict: "down", note: "Shorter" });
    assert.match(view.container.querySelector('[data-run="r3"]')!.textContent ?? "", /Shorter.*I’ll take that into account/);
  } finally {
    await view.unmount();
  }
});

test("a rating reaches a report older than the store's newest fifty runs", async () => {
  resetRegistry();
  const dir = mkdtempSync(join(tmpdir(), "polyth-agent-standing-"));
  const archive = new RunArchive(join(dir, "runs.sqlite"));
  try {
    const old = run({ runId: "r-old", ago: 3 * HOUR, signal: "update", headline: "Old report", summary: "From earlier today." });
    archive.put("agent-standing", old as never);
    const fresh = Array.from({ length: 50 }, (_, index) => run({ runId: `r-new-${index}`, ago: (index + 1) * 2 * MIN, signal: "quiet" }));
    const task = agent({ history: fresh });
    const writes = fakeServer([task], { archives: { [task.id]: archive } });
    const { host } = fakeHost();
    const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
    await act(async () => { await delay(250); });
    try {
      const report = turnWith(view.container, "Old report");
      assert.ok(report, "the archived report is in today's stream");
      assert.ok(buttonNamed(report, "Useful"), "checks without news after it leave it the last message");
      await act(async () => { buttonNamed(report, "Not useful")!.click(); await delay(60); });
      await act(async () => { buttonNamed(view.container, "Nothing")!.click(); await delay(100); });
      assert.equal(writes.some((write) => write.url.endsWith("/runs/r-old/feedback")), true, "feedback is sent for the archived run");
      assert.equal(buttonNamed(turnWith(view.container, "Old report"), "Not useful")!.getAttribute("aria-pressed"), "true", "and the result stays on the page without the run in the store");
    } finally {
      await view.unmount();
    }
  } finally {
    archive.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("what it asks is answered where it asked: a failed answer keeps its words, a pressed one becomes them", async () => {
  resetRegistry();
  const runId = "r-needs";
  const task = agent({
    nextRunAt: now + 2 * HOUR,
    history: [
      run({ runId: "r-other", ago: 2 * HOUR, signal: "update", headline: "Today report", summary: "A quiet day." }),
      run({
        runId, ago: 3 * 24 * HOUR, signal: "alert", headline: "Approve the letter",
        summary: "I ask for the deposit back.",
        artifacts: [{ kind: "file", ref: "docs/letter.md", title: "Letter to the pottery", source: "agent" }],
        needs: [
          { text: "Approve the letter to the pottery", kind: "decision", detail: "I ask for the deposit back." },
          { text: "Rotate the shop key", detail: "Do it yourself when you can." },
        ],
      }),
    ],
  });
  let runFail = true;
  const writes = fakeServer([task], {
    run: () => runFail ? response({ error: "unavailable", message: "The agent could not start" }, 503) : response(task),
  });
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const asked = () => task.history!.find((item) => item.runId === runId)!.needs!;
    const block = () => view.container.querySelector<HTMLElement>(`[data-run="${runId}"]`)!;
    assert.equal(statusOf(view.container), "Waiting for you (2): Approve the letter to the pottery");
    assert.ok(block(), "the day that waits is open");
    assert.match(block().textContent ?? "", /Letter to the pottery/, "the file it is about is in the message");
    assert.deepEqual([...block().querySelectorAll(".standing-reply")].map((button) => button.textContent), ["Go ahead", "Decline", "Done"], "a decision and a thing to do each have their answers");
    assert.equal(block().querySelectorAll(".standing-reply[data-main]").length, 1, "one of them leads");
    const bubbles = ["Go ahead", "Decline", "Done"].map((name) => buttonNamed(block(), name)!.closest(".standing-balloon")!.textContent ?? "");
    assert.match(bubbles[0]!, /^Needs your OKApprove the letter to the potteryI ask for the deposit back\./, "a yes stands under the very thing it agrees to");
    assert.equal(bubbles[1], bubbles[0]);
    assert.match(bubbles[2]!, /^Needs youRotate the shop key/);
    assert.match(view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!.placeholder, /own words/, "own words answer it too");

    await act(async () => { buttonNamed(block(), "Go ahead")!.click(); await delay(100); });
    assert.deepEqual(said(view.container), ["Go ahead"], "the pressed answer stands as the person's words");
    const unsent = () => view.container.querySelector<HTMLElement>('.standing-under-line[data-side="you"]')!;
    assert.match(unsent().textContent ?? "", /not sent/i);
    assert.equal(asked()[0]!.done, undefined, "an answer the agent never heard leaves the request open");
    assert.match(statusOf(view.container), /^Waiting for you/);

    runFail = false;
    await act(async () => { buttonNamed(unsent(), "Send again")!.click(); await delay(120); });
    const sent = writes.filter((write) => write.url.endsWith("/run")).at(-1)!.body;
    assert.equal(sent.shown, "Go ahead", "the page shows the short words");
    assert.match(String(sent.input), /Approve the letter to the pottery/, "the agent reads which request they answer");
    assert.equal(asked()[0]!.done?.answer, "yes");
    assert.deepEqual([...block().querySelectorAll(".standing-reply")].map((button) => button.textContent), ["Done"], "its answers are gone, the other request waits on");
    assert.match(block().textContent ?? "", /Approve the letter to the pottery/, "its words stay");

    await act(async () => { buttonNamed(block(), "Done")!.click(); await delay(60); });
    assert.equal(asked()[1]!.done?.by, "user");
    assert.match(statusOf(view.container), /^Next at/, "nothing waits any more");
    await act(async () => { buttonNamed(block(), "Undo")!.click(); await delay(60); });
    assert.equal(asked()[1]!.done, undefined);
    assert.ok(buttonNamed(block(), "Done"), "Undo brings the request back");
  } finally {
    await view.unmount();
  }
});

/** A host whose list knows one chat, and a package that answers what can be done with its work. */
function hostWithWork(chat: Partial<SessionProjection> & { id: string }, read: (sessionId: string) => readonly SessionWorkAction[] | Promise<readonly SessionWorkAction[]>) {
  const { host, sessions } = fakeHost();
  let row = { projectId: "pr-home", title: "Voice catalogue", status: "idle", createdAt: 1, updatedAt: 1, ...chat } as SessionProjection;
  const heard = new Set<() => void>();
  Object.assign(host, {
    sessions: { get: (id: string) => (id === row.id ? row : undefined), subscribe: (listener: () => void) => { heard.add(listener); return () => { heard.delete(listener); }; } },
    slots: { list: (slot: string) => (slot === "session.work.actions" ? [{ id: "test.work", order: 1, meta: { workActions: { read } } }] : []), subscribe: () => () => {} },
  });
  return { host, sessions, become(next: Partial<SessionProjection>) { row = { ...row, ...next }; for (const listener of [...heard]) listener(); } };
}
const WORK_CHAT = "79fe0324-6787-4b1e-9c55-1d2e3f4a5b6c";
const asksToMerge = () => agent({ history: [run({
  runId: "r-merge", ago: HOUR, signal: "update", headline: "The catalogue is ready", summary: "Body.",
  needs: [{ text: "Review and merge the catalogue", detail: "Then publish it.", url: `polyth://session/${WORK_CHAT}` }],
})] });
/** The buttons of a request and what each looks like. */
const replies = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>(".standing-reply:not([data-blank])")]
  .map((reply) => [reply.textContent, reply.dataset.main ? "accent" : reply.dataset.quiet ? "quiet" : "plain"]);

test("what only they can do has its button where it is asked, and Done only says that it is done", async () => {
  resetRegistry();
  const task = agent({ history: [run({ runId: "r-pr", ago: HOUR, signal: "update", headline: "Two things wait", summary: "Body.", needs: [
    { text: "Check the big update", detail: "CI is green.", url: "https://github.com/acme/app/pull/32" },
    { text: "Accept the agreement", url: "https://developer.apple.com/account" },
    { text: "Replace the publishing key" },
  ] })] });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const [pull, site, bare] = [...view.container.querySelectorAll<HTMLElement>(".standing-ask")].map((ask) => ask.closest<HTMLElement>(".standing-balloon")!);
    assert.deepEqual(replies(pull!), [["Open PR", "accent"], ["Done", "quiet"]]);
    const way = pull!.querySelector<HTMLAnchorElement>("a.standing-reply")!;
    assert.deepEqual([way.getAttribute("href"), way.getAttribute("target")], ["https://github.com/acme/app/pull/32", "_blank"]);
    assert.equal(pull!.querySelectorAll("a").length, 1, "the address is there once, as the button");
    assert.deepEqual(replies(site!), [["Open developer.apple.com", "plain"], ["Done", "quiet"]], "one request on the page carries the accent");
    assert.deepEqual(replies(bare!), [["Done", "plain"]], "nothing here does it, so Done is an ordinary button");

    await press(buttonNamed(pull!, "Done"), 60);
    assert.deepEqual(replies(pull!), []);
    assert.equal(pull!.querySelector("a")?.textContent, "Open PR", "once it is done the address stays, as words");
    await press(buttonNamed(site!, "Done"), 60);
    assert.deepEqual(replies(bare!), [["Done", "plain"]], "the last one left does not get an accent for it");
  } finally { await view.unmount(); }
});

test("a chat with work to integrate is finished from the request, and only then Done leads", async () => {
  resetRegistry();
  const task = asksToMerge();
  const writes = fakeServer([task]);
  const ran: string[] = [];
  let tell: (actions: readonly SessionWorkAction[]) => void = () => {};
  let finish: () => void = () => {};
  const { host, sessions, become } = hostWithWork({ id: WORK_CHAT, isolationSummary: "git-worktree" }, () => new Promise((resolve) => { tell = resolve; }));
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const bubble = () => view.container.querySelector(".standing-ask")!.closest<HTMLElement>(".standing-balloon")!;
    assert.ok(bubble().querySelector(".standing-reply[data-blank]"), "a blank holds the place of what is being read");
    assert.deepEqual(replies(bubble()), [["Done", "quiet"]], "and nothing that may change under the finger");
    const actions: SessionWorkAction[] = [
      { id: "review", label: "Review changes", leads: true, run: () => { ran.push("review"); } },
      { id: "integrate", label: "Integrate into devel", main: true, run: () => new Promise<void>((resolve) => { ran.push("integrate"); finish = resolve; }) },
    ];
    await act(async () => { tell(actions); await delay(10); });
    assert.ok(!bubble().querySelector("[data-blank]"));
    assert.deepEqual(replies(bubble()), [["Review changes", "plain"], ["Integrate into devel", "accent"], ["Done", "quiet"]]);

    await press(buttonNamed(bubble(), "Integrate into devel"));
    assert.deepEqual(ran, ["integrate"]);
    assert.equal(buttonNamed(bubble(), "Integrate into devel")!.getAttribute("aria-busy"), "true");
    assert.ok([...bubble().querySelectorAll<HTMLButtonElement>(".standing-reply")].every((button) => button.disabled), "one thing at a time");
    // Refused: what can be done is read again.
    await act(async () => { finish(); await delay(10); tell([]); await delay(10); });
    assert.deepEqual(replies(bubble()), [["Open chat", "accent"], ["Done", "quiet"]], "its own card explains what is in the way");
    await press(buttonNamed(bubble(), "Open chat"));
    assert.deepEqual(sessions, [WORK_CHAT]);

    await act(async () => { become({ isolationSummary: undefined, isolationMerge: { targetBranch: "devel", commit: "abc", at: Date.now() } }); await delay(10); tell([]); await delay(10); });
    assert.match(bubble().textContent ?? "", /Merged into devel/);
    assert.deepEqual(replies(bubble()), [["Done", "accent"]], "nothing is left but to say so");
    assert.equal(task.history![0]!.needs![0]!.done, undefined, "which only they can: there may be more to it than the merge");
    await press(buttonNamed(bubble(), "Done"), 60);
    assert.deepEqual(writes.filter(({ url }) => /needs|\/run$/.test(url)).map(({ url }) => /needs\/\d+$|run$/.exec(url)?.[0]), ["needs/0"], "the agent is not woken for it");
  } finally { await view.unmount(); }
});

test("work that was merged before it was asked about is no answer to it", async () => {
  resetRegistry();
  const task = asksToMerge();
  fakeServer([task]);
  const { host } = hostWithWork({ id: WORK_CHAT, isolationMerge: { targetBranch: "devel", commit: "abc", at: now - 2 * HOUR } }, () => []);
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const bubble = view.container.querySelector(".standing-ask")!.closest<HTMLElement>(".standing-balloon")!;
    assert.doesNotMatch(bubble.textContent ?? "", /Merged/);
    assert.deepEqual(replies(bubble), [["Open chat", "accent"], ["Done", "quiet"]]);
  } finally { await view.unmount(); }
});

test("the status names what an earlier day still waits for, and a press on it leads to those very words", async () => {
  resetRegistry();
  const task = agent({
    history: [
      run({ runId: "r-today", ago: 10 * MIN, signal: "update", headline: "Today report", summary: "A quiet day." }),
      run({
        runId: "r-asked", ago: 26 * HOUR, signal: "update", headline: "Builds are green", summary: "All gates passed.",
        needs: [{ text: "Create a new access token", detail: "The old one has expired." }],
      }),
    ],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const way = () => view.container.querySelector<HTMLButtonElement>(".standing-status > button");
    assert.equal(way()?.textContent, "Waiting for you: Create a new access token");
    await act(async () => { way()!.click(); await delay(300); });
    const landed = [...view.container.querySelectorAll<HTMLElement>(".standing-landed")];
    assert.deepEqual(landed.map((element) => element.classList.contains("standing-ask")), [true], "the request itself, not the report it closes");
    assert.match(landed[0]!.textContent ?? "", /Create a new access token.*has expired/s);

    await act(async () => { buttonNamed(view.container.querySelector('[data-run="r-asked"]')!, "Done")!.click(); await delay(60); });
    assert.match(statusOf(view.container), /^Next at/);
    assert.equal(way() === null, true, "a status that asks for nothing is only words");
  } finally { await view.unmount(); }
});

test("while it works the status speaks of the work and leads to no old request", async () => {
  resetRegistry();
  const task = agent({
    history: [
      { runId: "r-now", startedAt: now - MIN, status: "running", trigger: "schedule", sessionId: "s-now" },
      run({ runId: "r-asked", ago: 26 * HOUR, signal: "update", headline: "Builds are green", needs: [{ text: "Create a new access token" }] }),
    ],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    assert.equal(statusOf(view.container), "Working…");
    assert.equal(view.container.querySelector(".standing-status > button") === null, true);
  } finally { await view.unmount(); }
});

test("the settings set how wide the conversation is, the same setting every chat has", async () => {
  resetRegistry();
  setUiSettings({ chatWidth: "normal" });
  const task = agent({ history: [run({ runId: "r1", ago: 10 * MIN, signal: "update", headline: "Today report", summary: "A quiet day." })] });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    await openSettings(view.container);
    await openLook(view.container);
    const width = [...view.container.querySelectorAll<HTMLButtonElement>('[data-part="view"] button[aria-haspopup]')].at(-1)!;
    assert.match(width.textContent ?? "", /Normal/, "the row says how it is now");
    await act(async () => { width.click(); await delay(20); });
    const choices = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    assert.deepEqual(choices().map((item) => [item.textContent, item.getAttribute("aria-selected")]), [["Normal", "true"], ["Wide", "false"], ["Ultra wide", "false"]]);
    await act(async () => { choices()[1]!.click(); await delay(20); });
    assert.equal(getUiSettings().chatWidth, "wide");
    assert.equal(document.body.dataset.chatwidth, "wide");
  } finally {
    setUiSettings({ chatWidth: "normal" });
    await view.unmount();
  }
});

test("whether the person's own words answer its question is the agent's to tell; what it made of them stays under the question", async () => {
  resetRegistry();
  const task = agent({ history: [
    run({ runId: "r-ask", ago: HOUR, signal: "update", headline: "Two payments are due", summary: "Both are monthly.", needs: [
      { text: "Create the January drafts?", kind: "question", options: ["Both", "No"] },
    ] }),
  ] });
  const writes = fakeServer([task], { run: (body) => {
    task.history = [{ runId: "r-words", startedAt: Date.now(), status: "running", trigger: "manual", sessionId: "s1", input: String(body.input) }, ...task.history!];
    return response(task);
  } });
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  const block = () => view.container.querySelector<HTMLElement>('[data-run="r-ask"]')!;
  const answers = () => [...block().querySelectorAll(".standing-reply")].map((button) => button.textContent);
  const box = () => view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
  /** The agent's own word on it, and the page that reads it. */
  const reported = async (done?: NonNullable<ScheduleRunDto["needs"]>[number]["done"]) => {
    const [words, asked] = task.history!;
    Object.assign(words!, { status: "ok", finishedAt: Date.now(), signal: "update", headline: "Monday it is", summary: "I will." });
    if (done) asked!.needs![0]!.done = done;
    await act(async () => { await refreshAgents(); await delay(80); });
  };
  try {
    assert.deepEqual(answers(), ["Both", "No"]);
    assert.match(box().placeholder, /own words/);
    await act(async () => { typeInto(box(), "Remind me on Monday"); await delay(0); });
    await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(120); });
    assert.equal(writes.find((write) => write.url.endsWith("/run"))!.body.input, "Remind me on Monday", "as they wrote it");
    assert.ok(!writes.some((write) => write.url.includes("/needs/")), "nobody has settled it yet");
    assert.deepEqual(answers(), [], "the next move is the agent's, so its buttons are gone");
    assert.match(block().textContent ?? "", /Create the January drafts\?/);
    assert.equal(statusOf(view.container), "Working…");
    assert.doesNotMatch(box().placeholder, /own words/);

    await reported();
    assert.deepEqual(answers(), ["Both", "No"], "taken for something else, it waits again");
    assert.equal(statusOf(view.container), "Waiting for you: Create the January drafts?");

    await reported({ at: Date.now(), by: "agent", note: "both are made" });
    assert.deepEqual(answers(), []);
    assert.match(block().textContent ?? "", /Settled: both are made/);
    assert.doesNotMatch(statusOf(view.container), /Waiting for you/);
    await act(async () => { buttonNamed(block(), "Undo")!.click(); await delay(80); });
    assert.deepEqual(answers(), ["Both", "No"], "misunderstood, it is one press away");
  } finally { await view.unmount(); }
});

test("an answer written in the agent's full chat takes the buttons off its page before the person is back on it", async () => {
  resetRegistry();
  const task = agent({ history: [
    run({ runId: "r-ask", ago: HOUR, signal: "update", headline: "Two payments are due", summary: "Both are monthly.", needs: [
      { text: "Create the January drafts?", kind: "question", options: ["Both", "No"] },
    ] }),
  ] });
  fakeServer([task]);
  const { host } = fakeHost();
  let tell!: (event: { type: string; sessionId: string }) => void;
  const unbind = bindAgentsHost({
    sessions: { get: () => ({ purpose: "agent" }), subscribeEvents: (listener: typeof tell) => { tell = listener; return () => {}; } },
  } as unknown as Parameters<typeof bindAgentsHost>[0]);
  try {
    const page = await mounted(createElement(AgentsPage, { host, resource: task.id }));
    await act(async () => { await delay(180); });
    assert.equal(page.container.querySelectorAll(".standing-reply").length, 2);
    // Over to the chat: nothing of the agents is on the screen there.
    await page.unmount();
    task.history = [{ runId: "r-words", startedAt: Date.now(), status: "running", trigger: "manual", outside: "person", sessionId: "s1", input: "Both, please" }, ...task.history!];
    tell({ type: "turn/started", sessionId: "s1" });
    await delay(1_700);
    assert.equal(agentsSnapshot().agents?.[0]?.history?.[0]?.runId, "r-words", "heard without a page to ask for it");

    const back = await mounted(createElement(AgentsPage, { host, resource: task.id }));
    try {
      await act(async () => { await delay(180); });
      assert.match(back.container.querySelector('[data-run="r-ask"]')!.textContent ?? "", /Create the January drafts\?/);
      assert.equal(back.container.querySelectorAll(".standing-reply").length, 0);
    } finally { await back.unmount(); }
  } finally { unbind(); }
});

test("a declined need says so, can be taken back, and a failed run keeps its error in details", async () => {
  resetRegistry();
  const task = agent({
    history: [
      run({ runId: "r-fail", ago: 30 * MIN, status: "failed", cause: "error", error: "HTTP 503: sheet is unavailable", headline: "Could not check stock", summary: "The supplier sheet did not open. 120 of 214 items were checked." }),
      run({ runId: "r-ask", ago: 2 * HOUR, signal: "alert", headline: "Sell posters?", summary: "Six left.", needs: [{ text: "Stop selling posters?", kind: "decision", detail: "Six left." }] }),
    ],
  });
  const writes = fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const failed = turnWith(view.container, "Could not check stock");
    assert.match(failed.textContent ?? "", /The supplier sheet did not open\./);
    assert.match(failed.textContent ?? "", /goes on at/);
    assert.doesNotMatch(failed.textContent ?? "", /HTTP 503/, "a raw error stays out of the message");
    const about = await openAbout(failed);
    assert.match(about.textContent ?? "", /HTTP 503: sheet is unavailable/, "and is word for word in its details");
    assert.doesNotMatch(about.textContent ?? "", /tokens|cost|\$/);
    await act(async () => { buttonNamed(failed, "Try now")!.click(); await delay(30); });
    assert.ok(writes.some((write) => write.url.endsWith("/run")), "Try now starts the run again");
    assert.equal(statusOf(view.container), "Waiting for you: Stop selling posters?");

    const block = () => view.container.querySelector<HTMLElement>('[data-run="r-ask"]')!;
    await act(async () => { buttonNamed(block(), "Decline")!.click(); await delay(120); });
    assert.match(block().textContent ?? "", /Declined/);
    assert.equal(block().querySelector(".standing-reply"), null);
    assert.match(statusOf(view.container), /Will try again/);
    await act(async () => { buttonNamed(block(), "Undo")!.click(); await delay(80); });
    assert.match(block().textContent ?? "", /Stop selling posters\?/);
    assert.ok(buttonNamed(block(), "Go ahead"), "Undo brings the request back");
  } finally {
    await view.unmount();
  }
});

test("words said while it works wait under the work: changed, taken back or sent at once, and never lost to a stop", async () => {
  resetRegistry();
  const task = agent({
    history: [{ runId: "r-live", startedAt: now - 5 * MIN, status: "running", trigger: "manual", input: "Count the mugs", sessionId: "s1", activity: { kind: "text", text: "Counting", at: now - MIN } }],
    queued: [{ id: "m1", text: "And the bowls", at: now - 2 * MIN }, { id: "m2", text: "Skip the plates", at: now - MIN }],
  });
  const writes = fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const today = view.container.querySelector(".standing-day[data-today]")!;
    const order = [...today.querySelectorAll(".standing-you, .standing-busy > [role=status]")].map((row) => row.textContent);
    assert.deepEqual(order, ["Count the mugs", "Counting", "And the bowls", "Skip the plates"], "what waits stands under the work it waits for");
    const line = () => view.container.querySelector<HTMLElement>('.standing-waits .standing-under-line')!;
    assert.equal(view.container.querySelectorAll(".standing-waits .standing-under-line").length, 1, "one line under the last of them");
    assert.match(line().textContent ?? "", /after the answer/);

    await act(async () => { buttonNamed(line(), "Edit message")!.click(); await delay(20); });
    const field = view.container.querySelector<HTMLTextAreaElement>(".standing-waits textarea")!;
    assert.equal(field.value, "Skip the plates");
    await act(async () => { typeInto(field, "Skip the small plates"); await delay(0); });
    await act(async () => { buttonNamed(view.container, "Save")!.click(); await delay(80); });
    assert.equal(task.queued![1]!.text, "Skip the small plates");
    assert.equal(said(view.container).at(-1), "Skip the small plates");

    // Read while it was being changed: the new words go as the next message.
    await act(async () => { buttonNamed(line(), "Edit message")!.click(); await delay(20); });
    task.queued = [task.queued![0]!];
    await act(async () => { typeInto(view.container.querySelector<HTMLTextAreaElement>(".standing-waits textarea")!, "Only the bowls"); await delay(0); });
    await act(async () => { buttonNamed(view.container, "Save")!.click(); await delay(120); });
    assert.equal(writes.filter((write) => write.url.endsWith("/run")).at(-1)?.body.input, "Only the bowls");

    await act(async () => { buttonNamed(line(), "Cancel")!.click(); await delay(80); });
    assert.equal(task.queued!.length, 0, "a message taken back never reaches the agent");
  } finally { await view.unmount(); }

  resetRegistry();
  const held = agent({ id: "agent-held", history: [run({ runId: "r-cut", ago: 10 * MIN, status: "failed", stopped: true, cause: "person", trigger: "manual", input: "Count the mugs" })], queued: [{ id: "m3", text: "And the bowls", at: now - 8 * MIN }], queuedHeld: true });
  const later = fakeServer([held]);
  const second = await mounted(createElement(AgentsPage, { host, resource: held.id }));
  await act(async () => { await delay(180); });
  try {
    assert.match(second.container.querySelector(".standing-service")!.textContent ?? "", /^Stopped at/, "a stop is a line of the page, not a report");
    const waits = second.container.querySelector<HTMLElement>(".standing-waits")!;
    assert.match(waits.textContent ?? "", /And the bowls.*not sent/, "Stop keeps the words that waited");
    await act(async () => { buttonNamed(waits, "Send now")!.click(); await delay(60); });
    assert.ok(later.some((write) => write.url.endsWith("/queued") && write.method === "POST"));
  } finally { await second.unmount(); }
});

test("a permission is asked in the talk with its answers; typed words never stand for one of them", async () => {
  resetRegistry();
  const task = agent({
    approvals: { onTimeout: "reject", timeoutMinutes: 60 },
    history: [{ runId: "r-live", startedAt: now - 5 * MIN, status: "running", trigger: "schedule", sessionId: "s-ask", waiting: [{ requestId: "p1", kind: "permission", title: "npm run report", since: now - MIN }] }],
  });
  const writes = fakeServer([task]);
  const served = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith("/api/sessions/s-ask/events")
    ? response([{ id: "e1", sessionId: "s-ask", seq: 1, time: now - MIN, v: 1, type: "permission/requested", data: { requestId: "p1", permission: "bash", tool: "bash", patterns: ["npm run report"], allowedScopes: ["session", "project"] } }])
    : served(input, init)) as typeof fetch;
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(300); });
  try {
    const request = () => view.container.querySelector<HTMLElement>('.standing-row[data-kind="request"]')!;
    assert.match(request().querySelector(".standing-command")!.textContent ?? "", /npm run report/, "it says word for word what it would do");
    assert.match(request().textContent ?? "", /it will be declined/, "and what comes of silence");
    assert.deepEqual([...request().querySelectorAll(".standing-reply")].map((button) => button.textContent), ["Allow once", "Always allow", "No"]);
    const box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
    assert.doesNotMatch(box.placeholder, /own words/, "the composer does not offer to answer it");
    await act(async () => { typeInto(box, "yes, allow it"); await delay(0); });
    await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(80); });
    assert.equal(writes.some((write) => /permission/.test(write.url)), false, "typed words answer no permission");
    await act(async () => { buttonNamed(request(), "Allow once")!.click(); await delay(60); });
    const answered = writes.find((write) => /permission/.test(write.url))!;
    assert.match(JSON.stringify(answered.body), /"once"/);
    assert.equal(request().querySelector(".standing-reply"), null);
    assert.equal(request().querySelector(".standing-you")?.textContent, "Allow once", "the pressed answer stands as the person's words");
  } finally { await view.unmount(); }
});

/** Wait, up to 2 s, until the page shows turns and they have stopped changing. */
async function settledTurns(container: HTMLElement): Promise<void> {
  const end = Date.now() + 2_000;
  let last = "";
  let since = Date.now();
  while (Date.now() < end) {
    await act(async () => { await delay(25); });
    const shown = [...container.querySelectorAll(".standing-turn")].map((turn) => turn.textContent).join("\n");
    if (shown !== last) {
      last = shown;
      since = Date.now();
    } else if (shown && Date.now() - since >= 200) return;
  }
}

test("why it stopped is said once, in the place of the run it speaks of", async () => {
  resetRegistry();
  const failed = { runId: "r-cut", ago: 10 * MIN, status: "failed" as const, cause: "approval" as const, error: "approval timed out", sessionId: "s-9" };
  const missed = agent({ id: "agent-missed", history: [run(failed)] });
  const writes = fakeServer([missed]);
  const { host, sessions } = fakeHost();
  let view = await mounted(createElement(AgentsPage, { host, resource: missed.id }));
  await settledTurns(view.container);
  try {
    assert.equal(view.container.querySelectorAll(".standing-turn").length, 1, "one message, not a failure and a notice about it");
    assert.match(view.container.querySelector(".standing-turn")!.textContent ?? "", /There was no answer, so I did not go ahead\./);
    const about = await openAbout(view.container.querySelector<HTMLElement>(".standing-turn")!);
    assert.match(about.textContent ?? "", /approval timed out/);
    await act(async () => { buttonNamed(about, "Open full chat")!.click(); await delay(20); });
    assert.deepEqual(sessions, ["s-9"]);
    await act(async () => { buttonNamed(view.container, "Run it now")!.click(); await delay(60); });
    assert.ok(writes.some((write) => write.url.endsWith("/run")));
  } finally { await view.unmount(); }

  resetRegistry();
  const stopped = agent({ id: "agent-stopped", pauseAfterFailures: 3, tripped: { reason: "failures", message: "3 failed runs", at: now - 9 * MIN }, history: [run({ ...failed, cause: "error", error: "HTTP 503" })] });
  const resumed = fakeServer([stopped]);
  view = await mounted(createElement(AgentsPage, { host, resource: stopped.id }));
  await settledTurns(view.container);
  try {
    assert.equal(view.container.querySelectorAll(".standing-turn").length, 1);
    await act(async () => { buttonNamed(view.container, "Resume")!.click(); await delay(60); });
    assert.ok(resumed.some((write) => write.url.endsWith("/resume")));
  } finally { await view.unmount(); }
});

test("paused, draft and first days show their own end states; an agent of the repository says so in its settings", async () => {
  resetRegistry();
  const pausedTask = agent({ id: "agent-paused", enabled: false, updatedAt: now - 2 * 24 * HOUR, history: [run({ runId: "p1", ago: 3 * 24 * HOUR, headline: "Old news" })] });
  fakeServer([pausedTask]);
  const { host } = fakeHost();
  let view = await mounted(createElement(AgentsPage, { host, resource: pausedTask.id }));
  await act(async () => { await delay(150); });
  try {
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /Paused since/);
    assert.match(view.container.querySelector(".standing-service")!.textContent ?? "", /Scheduled checks are paused/);
    const resume = buttonNamed(view.container, "Resume checks")!;
    assert.ok(resume);
    await act(async () => { resume.click(); await delay(60); });
    assert.equal(pausedTask.enabled, true);
  } finally { await view.unmount(); }

  resetRegistry();
  const draftTask = agent({ id: "agent-draft", enabled: false, runs: 0, nextRunAt: null, lastRunAt: undefined, history: [], updatedAt: now });
  fakeServer([draftTask]);
  view = await mounted(createElement(AgentsPage, { host, resource: draftTask.id }));
  await act(async () => { await delay(150); });
  try {
    assert.match(view.container.querySelector(".standing-service")!.textContent ?? "", /not active yet/);
    assert.ok(buttonNamed(view.container, "Activate"));
  } finally { await view.unmount(); }

  resetRegistry();
  const newTask = agent({ id: "agent-new", history: [], nextRunAt: now + 24 * HOUR, description: "Watches prices every morning.", source: "loop-file", ...({ trustState: "trusted-current-version" } as object) });
  const writes = fakeServer([newTask]);
  view = await mounted(createElement(AgentsPage, { host, resource: newTask.id }));
  await act(async () => { await delay(150); });
  try {
    assert.match(view.container.querySelector(".standing-said")?.textContent ?? "", /Watches prices every morning\./);
    const replies = [...view.container.querySelectorAll<HTMLButtonElement>(".standing-reply")];
    assert.equal(replies.length, 2, "a first day offers two replies");
    const box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
    await act(async () => { replies[0]!.click(); await delay(80); });
    assert.match(String(writes.find((write) => write.url.endsWith("/run"))?.body.input ?? ""), /Check now/);
    assert.equal(box.value, "");
    await openSettings(view.container);
    assert.match(view.container.querySelector(".agent-editor")!.textContent ?? "", /defined by its file in the repository/);
  } finally { await view.unmount(); }
});

/** The page behind the three dots, and what opens from it. */
const pressIn = async (container: HTMLElement, selector: string): Promise<void> => {
  const button = container.querySelector<HTMLButtonElement>(selector);
  assert.ok(button, `${selector} is there to press`);
  await act(async () => { button.click(); await delay(40); });
};
const openSettings = (container: HTMLElement) => pressIn(container, ".standing-more-sign");
/** "Fine-tuning", and in it how the conversation looks. */
async function openLook(container: HTMLElement): Promise<void> {
  if (!container.querySelector('[data-part="view"]')) await pressIn(container, ".agent-fine > .agent-fold-title > button");
  await pressIn(container, '[data-part="view"] .agent-fold-head');
}
const signs = (container: HTMLElement) => [...container.querySelectorAll<HTMLButtonElement>(".standing-view")];

test("on a narrow page the head is two islands: the signs of the views share one with the three dots, and the light says which is open", async () => {
  resetRegistry();
  const task = agent({ history: [run({ runId: "r1", ago: 1, signal: "update", headline: "Prices fell", summary: "Body." })] });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    assert.ok(view.container.querySelector(".standing[data-islands]"), "the page knows it is narrow");
    const islands = [...view.container.querySelectorAll(".standing-head .ui-glass-island")];
    assert.equal(islands.length, 2);
    assert.equal(islands[1]!.querySelectorAll(".standing-view, .standing-actions button").length, 3, "two views and the three dots, search is behind them");
    const at = () => view.container.querySelector<HTMLElement>(".standing-views")!.dataset.at;
    assert.ok(view.container.querySelector(".standing-views > .standing-flow"));
    assert.equal(at(), "0");
    await act(async () => { signs(view.container)[1]!.click(); await delay(60); });
    assert.equal(at(), "1");
    await openSettings(view.container);
    assert.equal(at(), "2", "the light goes on to the three dots");
    assert.equal(view.container.querySelector(".standing-more-sign")!.getAttribute("aria-expanded"), "true");
    await pressIn(view.container, '[data-leads="memory"]');
    assert.equal(at(), "2", "and stays there on a page that opened from it");
    await pressIn(view.container, ".standing-more-back");
    assert.ok(view.container.querySelector(".agent-editor"), "Back returns to it");
    assert.equal(document.activeElement, view.container.querySelector('[data-leads="memory"]'), "to the very row");
    await openSettings(view.container);
    assert.equal(at(), "1", "pressed again, it gives back the view it was opened from");
  } finally { await view.unmount(); }
});

/** The agent's tasks, opened from the sign in the head. */
async function openTasks(container: HTMLElement): Promise<HTMLElement> {
  await act(async () => { signs(container)[1]!.click(); await delay(60); });
  return container.querySelector<HTMLElement>(".agent-tasks")!;
}
const press = (target: Element | null | undefined, ms = 40) => act(async () => { (target as HTMLElement).click(); await delay(ms); });
const taskRows = (container: ParentNode) => [...container.querySelectorAll<HTMLButtonElement>(".agent-task")];
const taskRow = (container: ParentNode, words: RegExp) => taskRows(container).find((row) => words.test(row.textContent ?? ""));
/** The card in sight. */
const openCard = (container: ParentNode) => container.querySelector<HTMLElement>(".agent-card:not([inert])");
/** In short steps: what happens inside one `act` is drawn only when it ends. */
const wait = async (ms: number) => { for (const end = Date.now() + ms; Date.now() < end;) await act(async () => { await delay(30); }); };
/** Press what puts the card away, and wait until it is gone: its way out begins with the next drawing. */
const pressAway = async (target: Element | null | undefined) => { await press(target, 0); await wait(420); };
/** An answer, the moment it is seen for, and the card that comes after it. */
const pressAnswer = async (target: Element | null | undefined) => { await press(target, 0); await wait(760); };

test("the chats an agent opened stand under its tasks: what needs the person first, what is over folded, each a press away", async () => {
  resetRegistry();
  const task = agent({ duties: [{ id: "d1", text: "Backups run", at: 1, by: "user" }] });
  const openedBy = { sessionId: "s1", source: "agents", id: task.id };
  const day = new Date(2026, 9, 12, 12).getTime();
  const chat = (id: string, patch: Partial<SessionProjection>): SessionProjection => ({
    id, projectId: task.projectId, title: id, status: "idle", createdAt: 1, updatedAt: day, openedBy, ...patch,
  });
  const merged = (id: string, updatedAt: number) => chat(id, { updatedAt, isolationMerge: { targetBranch: "devel", commit: "c", at: day } });
  fakeServer([task], { opened: [
    chat("Fix the menu", { status: "working" }),
    chat("Read the logs", { lastTurnAt: day, updatedAt: day - 1 }),
    merged("Done 1", day - 2), merged("Done 2", day - 3), merged("Done 3", day - 4), merged("Done 4", day - 5),
    chat("Old page", { isolationSummary: "git-worktree", updatedAt: day - 9 }),
    chat("Put away", { status: "archived" }),
    chat("Of another agent", { openedBy: { ...openedBy, id: "someone-else" } }),
  ] });
  const { host, sessions } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const tasks = await openTasks(view.container);
    await act(async () => { await delay(30); });
    const opened = () => taskRows(tasks.querySelector('[data-tasks="opened"]')!).map((row) => row.textContent);
    const over = `Merged into devel · ${dayLabel(day)}`;
    assert.deepEqual(opened(), [
      "Old pageChanges not merged yet", "Fix the menuWorking", `Read the logsCompleted · ${dayLabel(day)}`, `Done 1${over}`, `Done 2${over}`, "Earlier: 2",
    ]);
    assert.equal(taskRow(tasks, /Old page/)!.querySelector("small")!.dataset.tone, "asks", "only the person can merge it");
    await press(taskRow(tasks, /Earlier/));
    assert.equal(opened().length, 7, "and the rest is one press away");
    await press(taskRow(tasks, /Old page/));
    assert.deepEqual(sessions, ["Old page"]);

    // What the app hears of a chat is newer than the list it began with.
    await act(async () => { setSessions(task.projectId, [chat("Fix the menu", { status: "idle", attention: { permissions: 1 } as SessionProjection["attention"] })]); });
    assert.match(opened()[0]!, /^Fix the menuApproval required$/);
  } finally {
    setSessions(task.projectId, []);
    await view.unmount();
  }
});

test("the tasks stand beside the conversation, the schedule under their hour, and what was done leads to its report", async () => {
  resetRegistry();
  const task = agent({
    cadence: { kind: "cron", expression: "0 7 * * *", timeZone: "UTC" },
    nextWake: [{ id: "n1", text: "Look at the new prices", at: Date.now(), by: "agent" }],
    duties: [{ id: "d1", text: "Backups run", at: 1, by: "user" }],
    history: [run({ runId: "r1", ago: 1, signal: "update", trigger: "schedule", headline: "Prices fell", summary: "Body." })],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    assert.deepEqual(signs(view.container).map((sign) => sign.getAttribute("aria-label")), ["Conversation", "Planner"]);
    const talk = view.container.querySelector(".standing-talk")!;
    const tasks = await openTasks(view.container);
    assert.ok(tasks, "the tasks open");
    assert.ok(view.container.querySelector(".standing-talk") === talk, "the conversation is not drawn anew");
    assert.ok(talk.hasAttribute("inert"), "and cannot be reached under it");
    assert.ok(!tasks.querySelector(".agent-asks"), "nothing waits, so nothing says so");
    assert.match(tasks.querySelector(".agent-tasks-when")!.textContent!, /every day$/);
    assert.deepEqual(taskRows(tasks).map((row) => row.textContent), ["Check stock every morning", "Look at the new pricesset aside by the agent", "Backups run"]);

    await press(tasks.querySelector(".agent-tasks-when"));
    const plan = view.container.querySelector(".agent-plan")!;
    assert.equal(plan.querySelectorAll(".agent-plan-day").length, 7, "the week stands on the page under the hour");
    assert.ok(!view.container.querySelector(".agent-tasks-when"));
    await press(view.container.querySelector(".standing-more-back"));
    assert.ok(!view.container.querySelector(".agent-plan"), "and Back leads to the tasks");
    await press(view.container.querySelector(".agent-tasks-when"));
    const done = [...view.container.querySelectorAll<HTMLButtonElement>("button.agent-plan-what")].find((row) => /Prices fell/.test(row.textContent ?? ""))!;
    await press(done, 60);
    assert.ok(!view.container.querySelector(".agent-tasks"), "what was done leads to its report");
    assert.equal(signs(view.container)[0]!.getAttribute("aria-current"), "page");
    assert.ok(!talk.hasAttribute("inert"));
    assert.ok((await openTasks(view.container)).querySelector(".agent-tasks-when"), "the next visit begins with the tasks again");
  } finally { await view.unmount(); }
});

test("one field takes a task for the next wake, for every one or for now, and keeps what was refused", async () => {
  resetRegistry();
  const task = agent({ duties: [], nextWake: [] });
  let away = false;
  const writes = fakeServer([task], { refuse: () => away });
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const tasks = await openTasks(view.container);
    const field = () => tasks.querySelector<HTMLTextAreaElement>(".agent-tasks-field textarea")!;
    const ways = () => [...tasks.querySelectorAll<HTMLButtonElement>(".agent-tasks-to [role=radio]")];
    const chosen = () => ways().filter((way) => way.getAttribute("aria-checked") === "true").map((way) => way.dataset.to);
    const enter = () => act(async () => { field().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event); await delay(40); });
    assert.equal(ways().length, 0, "at rest it is one field");
    await act(async () => { typeInto(field(), "Look at the new prices"); await delay(0); });
    assert.deepEqual([ways().map((way) => way.dataset.to), chosen()], [["next", "always", "now"], ["next"]]);
    await enter();
    assert.deepEqual(writes.at(-1), { url: "/api/schedule/agent-standing/next-wake", method: "POST", body: { text: "Look at the new prices" } });
    assert.equal(field().value, "", "the field is free for the next one");
    assert.ok(taskRow(tasks.querySelector('[data-tasks="next"]')!, /new prices/));

    await act(async () => { typeInto(field(), "Backups run"); await delay(0); });
    await press(ways()[1], 0);
    assert.deepEqual(chosen(), ["always"]);
    away = true;
    await enter();
    assert.equal(field().value, "Backups run", "what could not be kept stays in the field");
    away = false;
    await enter();
    assert.deepEqual([writes.at(-1)!.url, writes.at(-1)!.body], ["/api/schedule/agent-standing/duties", { text: "Backups run" }]);
    assert.ok(taskRow(tasks.querySelector('[data-tasks="always"]')!, /Backups run/));

    await act(async () => { typeInto(field(), "Count the boxes"); await delay(0); });
    await press(ways()[2], 0);
    await enter();
    const started = writes.find(({ url }) => url.endsWith("/run"))!;
    assert.equal(started.body.input, "Count the boxes");
  } finally { await view.unmount(); }
});

test("a task opens on a card: its words and its time are saved as the card goes, and Escape gives them up", async () => {
  resetRegistry();
  const task = agent({
    manualOnly: true, nextRunAt: null,
    nextWake: [{ id: "n1", text: "Look at the prices", at: Date.now(), by: "agent" }, { id: "n2", text: "Count the boxes", at: Date.now(), by: "user" }],
    duties: [{ id: "d1", text: "Backups run", at: 1, by: "user" }],
  });
  let away = false;
  const writes = fakeServer([task], { refuse: () => away });
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  const card = () => openCard(view.container);
  const words = () => card()!.querySelector<HTMLTextAreaElement>(".agent-card-words")!;
  const sign = (label: string) => card()!.querySelector(`button[aria-label="${label}"]`);
  const when = (label: string) => [...card()!.querySelectorAll<HTMLButtonElement>(".agent-card-when [role=tab]")].find((tab) => tab.textContent === label);
  const saved = () => writes.filter(({ url }) => /next-wake|duties|\/run$/.test(url)).map(({ url, method, body }) => [method, url.replace("/api/schedule/agent-standing/", ""), body.text ?? body.input ?? null]);
  try {
    const tasks = await openTasks(view.container);
    assert.match(tasks.querySelector("section > p")!.textContent!, /does not wake by itself/, "what it always looks after wakes nobody");
    await press(taskRow(tasks, /Look at the prices/));
    assert.equal(words().value, "Look at the prices");
    assert.ok(sign("Close"), "nothing to save yet");
    await act(async () => { typeInto(words(), "Look at the new prices"); await delay(0); });
    await act(async () => { words().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); await delay(0); });
    await wait(420);
    assert.ok(!card(), "it goes");
    assert.deepEqual(saved(), [], "Escape leaves the words as they were");

    await press(taskRow(tasks, /Look at the prices/));
    await act(async () => { typeInto(words(), "Look at the new prices"); await delay(0); });
    await pressAway(sign("Save"));
    assert.deepEqual(saved(), [["PATCH", "next-wake/n1", "Look at the new prices"]]);
    assert.ok(taskRow(tasks, /^Look at the new prices$/), "reworded, it is the person's own");

    // Moved to what it always looks after: kept there before it is gone from here.
    await press(taskRow(tasks, /new prices/));
    await press(when("Always"), 0);
    await pressAway(view.container.querySelector(".agent-cards-veil"));
    assert.deepEqual(saved().slice(1), [["POST", "duties", "Look at the new prices"], ["DELETE", "next-wake/n1", null]]);

    // Done now, a one-time task has nothing left to wait for.
    await press(taskRow(tasks, /Count the boxes/));
    await pressAway([...card()!.querySelectorAll("button")].find((button) => button.textContent === "Do it now"));
    assert.deepEqual(saved().slice(3), [["POST", "run", "Count the boxes"], ["DELETE", "next-wake/n2", null]]);

    // What cannot be saved comes back with the words in it.
    await press(taskRow(tasks, /Backups run/));
    away = true;
    await act(async () => { typeInto(words(), "Backups run every night"); await delay(0); });
    await pressAway(sign("Save"));
    assert.equal(words().value, "Backups run every night");
    away = false;
    await pressAway(sign("Save"));
    assert.deepEqual(saved().at(-1), ["PATCH", "duties/d1", "Backups run every night"]);
    await press(taskRow(tasks, /every night/));
    await pressAway(sign("Remove “Backups run every night”"));
    assert.deepEqual(saved().at(-1), ["DELETE", "duties/d1", null]);
    assert.deepEqual(taskRows(tasks.querySelector('[data-tasks="always"]')!).map((row) => row.textContent), ["Look at the new prices"]);
  } finally { await view.unmount(); }
});

test("what waits for the person is one stack: an answer goes out from its card and the next one comes", async () => {
  resetRegistry();
  const task = agent({
    history: [run({ runId: "r1", ago: HOUR, signal: "alert", headline: "Three things", summary: "Body.", needs: [
      { text: "Update the packages?", kind: "decision", detail: "The tests pass." },
      { text: "When should the report come?", kind: "question", options: ["Monday", "Friday"] },
      { text: "Pay for the domain" },
    ] as ScheduleRunDto["needs"] })],
  });
  const writes = fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  const card = () => openCard(view.container)!;
  const button = (label: string) => [...card().querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === label);
  const answers = () => writes.filter(({ url }) => /needs|\/run$/.test(url)).map(({ url, body }) => [/needs\/\d+$|run$/.exec(url)![0], body.done ?? body.input, ...(body.answer ? [body.answer] : [])]);
  try {
    const tasks = await openTasks(view.container);
    const stack = tasks.querySelector<HTMLElement>(".agent-asks")!;
    assert.equal(stack.textContent, "Waiting for you3Update the packages?");
    assert.equal(stack.dataset.under, "2");
    await press(stack);
    assert.deepEqual([...view.container.querySelectorAll(".agent-card-kicker")].map((line) => line.textContent), ["Needs your OK1 of 3", "Question2 of 3", "Needs action3 of 3"]);
    assert.match(card().textContent!, /The tests pass\./);

    // A no can be taken back at once, and the person stays where they are.
    await press(button("Decline"), 20);
    assert.match(card().querySelector(".agent-card-given")!.textContent!, /Decline/);
    await pressAnswer(button("Undo"));
    assert.match(card().textContent!, /Update the packages/, "nobody is taken on after changing their mind");
    assert.ok(button("Go ahead"));

    await pressAnswer(button("Go ahead"));
    assert.match(card().textContent!, /When should the report come/, "the next one that waits comes by itself");
    assert.ok(document.activeElement === card(), "and the keyboard goes with it");
    assert.equal(stack.textContent, "Waiting for you2When should the report come?", "the stack already says what is left");
    const own = card().querySelector<HTMLTextAreaElement>(".agent-card-own textarea")!;
    await act(async () => { typeInto(own, "On the first of the month"); await delay(0); });
    await pressAnswer(button("Send"));
    await pressAnswer(button("Done"));
    await wait(420);
    assert.ok(!view.container.querySelector(".agent-cards"), "nothing is left to ask, so the cards are gone");
    assert.ok(!tasks.querySelector(".agent-asks"));
    assert.deepEqual(answers(), [
      ["needs/0", true, "no"], ["run", "No, do not do this: Update the packages?. Close the request and find another way if there is one."], ["needs/0", false],
      ["needs/0", true, "yes"], ["run", "Yes, go ahead: Update the packages?"],
      ["needs/1", true], ["run", "My answer to “When should the report come?”: On the first of the month"],
      ["needs/2", true],
    ]);
  } finally { await view.unmount(); }
});

test("a card of the stack does the thing it asks for; what leads elsewhere puts the cards away first", async () => {
  resetRegistry();
  const task = asksToMerge();
  task.history![0]!.needs!.push({ text: "Check the big update", url: "https://github.com/acme/app/pull/32" }, { text: "Pay for the domain" });
  fakeServer([task]);
  const ran: string[] = [];
  const { host } = hostWithWork({ id: WORK_CHAT, isolationSummary: "git-worktree" }, () => [
    { id: "review", label: "Review changes", leads: true, run: () => { ran.push(`review, cards ${document.querySelector(".agent-cards") ? "shown" : "gone"}`); } },
    { id: "integrate", label: "Integrate into devel", main: true, run: () => { ran.push("integrate"); } },
  ]);
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  const look = (card: ParentNode) => [...card.querySelectorAll<HTMLElement>(".agent-card-answers .ui-btn")].map((button) => [button.textContent, /ui-btn--(\w+)/.exec(button.className)![1]]);
  try {
    const tasks = await openTasks(view.container);
    await press(tasks.querySelector(".agent-asks"));
    const cards = [...view.container.querySelectorAll<HTMLElement>(".agent-card")];
    assert.deepEqual(cards.map(look), [
      [["Review changes", "quiet"], ["Integrate into devel", "primary"], ["Done", "ghost"]],
      [["Open PR", "primary"], ["Done", "ghost"]],
      [["Done", "quiet"]],
    ]);
    assert.equal(cards[1]!.querySelector<HTMLAnchorElement>("a.ui-btn")!.getAttribute("href"), "https://github.com/acme/app/pull/32");
    await press(buttonNamed(openCard(view.container)!, "Integrate into devel"));
    assert.ok(openCard(view.container), "it is done from the card");
    await press(buttonNamed(openCard(view.container)!, "Review changes"), 0);
    await wait(420);
    assert.equal(ran[0], "integrate");
    assert.match(ran[1] ?? "", /^review/);
  } finally { await view.unmount(); }
});

test("what a review proposes waits after everything else: its card says what would change, and nothing changes without a yes", async () => {
  resetRegistry();
  const proposal = (id: string, change: AgentProposalDto["change"], why: string): AgentProposalDto => ({ id, at: Date.now(), sessionId: "the-review", change, why });
  const task = agent({
    proposals: [
      proposal("p1", { kind: "beat", everyMinutes: 480, was: 180 }, "86 of 105 checks found nothing."),
      proposal("p2", { kind: "replace", find: "every new build", put: "a new build only once" }, "It told of one build four times."),
    ],
    history: [run({ runId: "r1", ago: HOUR, signal: "alert", headline: "One thing", summary: "Body.", needs: [{ text: "Pay for the domain" }] as ScheduleRunDto["needs"] })],
  });
  let away = true;
  const writes = fakeServer([task], { refuse: (url) => away && url.endsWith("/proposals/p1") });
  const { host, sessions } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  const card = () => openCard(view.container)!;
  const button = (label: string) => [...card().querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === label);
  const answers = () => writes.filter(({ url }) => url.includes("/proposals/")).map(({ url, body }) => [url.split("/").at(-1), body.accepted]);
  // The next card comes when the answer is in, which a busy computer takes its time over.
  const comes = async (title: string) => {
    const shown = () => card().querySelector("h2")!.textContent;
    for (let i = 0; i < 40 && shown() !== title; i++) await wait(50);
    assert.equal(shown(), title);
  };
  try {
    const tasks = await openTasks(view.container);
    assert.equal(tasks.querySelector(".agent-asks")!.textContent, "Waiting for you3Pay for the domain");
    await press(tasks.querySelector(".agent-asks"));
    assert.deepEqual([...view.container.querySelectorAll(".agent-card-kicker")].map((line) => line.textContent), ["Needs action1 of 3", "Suggestion2 of 3", "Suggestion3 of 3"]);
    await pressAnswer(button("Done"));

    await comes("Check every 8 h?");
    assert.equal(card().querySelector(".agent-card-why")!.textContent, "86 of 105 checks found nothing.");
    assert.match(card().textContent!, /Now: every 3 h/);
    await pressAnswer(button("Accept"));
    assert.ok(card().querySelector(".agent-card-mishap"), "it did not go out, and the card says so");
    away = false;
    await pressAnswer(button("Accept"));

    await comes("Change the instructions?");
    assert.deepEqual([...card().querySelectorAll(".agent-card-facts")].map((text) => text.textContent), ["every new build", "a new build only once"], "the words that go and the words that come");
    await pressAnswer(button("Decline"));
    assert.match(card().querySelector(".agent-card-given")!.textContent!, /Declined/, "the last card stays: a \"no\" can be taken back nowhere else");
    await pressAnswer(button("Undo"));
    assert.ok(button("Accept"), "it asks again");
    assert.deepEqual(answers(), [["p1", true], ["p1", true], ["p2", false], ["p2", null]]);
    await press([...card().querySelectorAll("button")].find((item) => /^Work review · /.test(item.textContent ?? "")), 420);
    assert.deepEqual(sessions, ["the-review"], "the review itself is one press away");
  } finally { await view.unmount(); }
});

test("an answer that did not go out stays with its card, and so does its way to be given again", async () => {
  resetRegistry();
  const task = agent({ history: [run({ runId: "r1", ago: HOUR, signal: "alert", headline: "Two things", summary: "Body.", needs: [
    { text: "Update the packages?", kind: "decision" }, { text: "Pay for the domain" },
  ] as ScheduleRunDto["needs"] })] });
  let away = true;
  const writes = fakeServer([task], { refuse: (url) => away && url.endsWith("/run") });
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  const card = () => openCard(view.container)!;
  const yes = () => [...card().querySelectorAll("button")].find((item) => item.textContent === "Go ahead");
  try {
    await press((await openTasks(view.container)).querySelector(".agent-asks"));
    await pressAnswer(yes());
    assert.match(card().textContent!, /Update the packages/, "nobody is led away from it");
    assert.ok(card().querySelector(".agent-card-mishap"), "it says so");
    away = false;
    await pressAnswer(yes());
    assert.match(card().textContent!, /Pay for the domain/);
    assert.equal(writes.filter(({ url }) => url.endsWith("/run")).length, 2);
    assert.equal(agentStream(task).getState().outgoing.filter(({ state }) => state === "failed").length, 0, "the words that failed are not left in the talk as well");
  } finally { await view.unmount(); }
});

test("a task whose run could not begin stays on the list as it was put, and the reason is said at once", async () => {
  resetRegistry();
  const task = agent({ nextWake: [{ id: "n1", text: "Count the boxes", at: Date.now(), by: "user" }] });
  let tries = 0;
  const writes = fakeServer([task], {
    run: ({ input }) => {
      tries += 1;
      task.history = [{ runId: `r-none-${tries}`, startedAt: Date.now(), finishedAt: Date.now(), status: "failed", cause: "start", error: "The harness is not installed", trigger: "manual", ...(input ? { input: String(input) } : {}) }, ...task.history ?? []];
      return response(task);
    },
  });
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  let heard = getState().uiErrorSeq;
  /** What the page has said since it was last asked. */
  const told = () => { const { uiError, uiErrorSeq } = getState(); const said = uiErrorSeq === heard ? null : uiError; heard = uiErrorSeq; return said; };
  const saved = () => writes.filter(({ url }) => /next-wake|\/run$/.test(url)).map(({ url, method, body }) => [method, url.replace("/api/schedule/agent-standing/", ""), body.text ?? body.input ?? null]);
  const reason = "Could not start: The harness is not installed";
  try {
    const tasks = await openTasks(view.container);
    await press(taskRow(tasks, /Count the boxes/));
    await act(async () => { typeInto(openCard(view.container)!.querySelector(".agent-card-words")!, "Count the boxes twice"); await delay(0); });
    await pressAway([...openCard(view.container)!.querySelectorAll("button")].find((button) => button.textContent === "Do it now"));
    await wait(120);
    assert.deepEqual(saved(), [["POST", "run", "Count the boxes twice"], ["PATCH", "next-wake/n1", "Count the boxes twice"]], "not taken off, and the new words are not lost");
    assert.ok(taskRow(tasks, /Count the boxes twice/));
    assert.equal(told(), reason);

    // The sign by the hour says it too, and words for now stay in the field.
    await press(tasks.querySelector('.agent-tasks-head button[aria-label="Run now"]'));
    await wait(60);
    assert.equal(told(), reason);
    const field = tasks.querySelector<HTMLTextAreaElement>(".agent-tasks-field textarea")!;
    await act(async () => { field.focus(); typeInto(field, "Weigh them"); await delay(0); });
    await press(tasks.querySelector('[data-to="now"]'));
    await press(tasks.querySelector(".agent-tasks-field button"));
    await wait(60);
    assert.equal(field.value, "Weigh them");
    assert.equal(told(), reason);
    assert.equal(tries, 3);
  } finally { await view.unmount(); }
});

test("a run that stands still for a permission is answered on its card, in the words of what it would do", async () => {
  resetRegistry();
  const task = agent({
    history: [
      { runId: "r-live", startedAt: now - 5 * MIN, status: "running", trigger: "schedule", sessionId: "s-ask", waiting: [{ requestId: "p1", kind: "permission", title: "npm run report", since: Date.now() - 3 * MIN }, { requestId: "k1", kind: "secret", title: "Nightly token", since: now - MIN }] },
      run({ runId: "r1", ago: HOUR, signal: "alert", headline: "One thing", summary: "Body.", needs: [{ text: "Pay for the domain" }] as ScheduleRunDto["needs"] }),
    ],
  });
  const writes = fakeServer([task]);
  const served = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith("/api/sessions/s-ask/events")
    ? response([{ id: "e1", sessionId: "s-ask", seq: 1, time: now - MIN, v: 1, type: "permission/requested", data: { requestId: "p1", permission: "bash", tool: "bash", patterns: ["npm run report"], allowedScopes: ["session", "project"] } }])
    : served(input, init)) as typeof fetch;
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(300); });
  const card = () => openCard(view.container)!;
  const labels = () => [...card().querySelectorAll(".agent-card-answers button")].map((button) => button.textContent);
  try {
    const stack = (await openTasks(view.container)).querySelector<HTMLElement>(".agent-asks")!;
    assert.match(stack.textContent!, /^Waiting for you3/, "what holds a run comes before what a report asked");
    await press(stack);
    assert.match(card().textContent!, /May it do this\?/);
    assert.match(card().querySelector(".agent-card-facts")!.textContent!, /npm run report/, "word for word");
    assert.match(card().querySelector(".agent-card-note")!.textContent!, /3 min/, "and how long the run has stood still");
    assert.deepEqual(labels(), ["Allow once", "Always allow", "No"]);
    await pressAnswer([...card().querySelectorAll("button")].find((button) => button.textContent === "Allow once"));
    assert.match(JSON.stringify(writes.find(({ url }) => /permission/.test(url))!.body), /"once"/);
    // A key is given where it was asked, never on a card.
    assert.match(card().textContent!, /Nightly token/);
    assert.deepEqual(labels(), ["Answer in the conversation"]);
    await pressAway(card().querySelector(".agent-card-answers button"));
    assert.equal(signs(view.container)[0]!.getAttribute("aria-current"), "page");
    assert.ok(!view.container.querySelector(".agent-cards"));
  } finally { await view.unmount(); }
});

test("the week is drawn from an answer that comes after the planner moved between one agent and all", async () => {
  resetRegistry();
  localStorage.clear();
  const tasks = [
    agent({ id: "agent-standing", cadence: { kind: "cron", expression: "15 7 * * *", timeZone: "UTC" } }),
    agent({ id: "agent-other", title: "Night watch", cadence: { kind: "cron", expression: "45 3 * * *", timeZone: "UTC" } }),
  ];
  fakeServer(tasks);
  const asked: Array<{ expression: string; until: number; answer(): void }> = [];
  const others = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== "/api/schedule/preview") return others(input, init);
    const { cadence, until } = JSON.parse(String(init!.body)) as { cadence: { expression: string }; until: number };
    return new Promise<Response>((resolve) => {
      asked.push({ expression: cadence.expression, until, answer: () => resolve(response({ runs: [1, 2, 3].map((day) => until - day * 24 * HOUR + HOUR), description: "" })) });
    });
  }) as typeof fetch;
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: "agent-standing" }));
  await act(async () => { await delay(180); });
  try {
    await openTasks(view.container);
    await press(view.container.querySelector(".agent-tasks-when"), 60);
    const scope = async (name: string) => act(async () => { [...view.container.querySelectorAll<HTMLButtonElement>(".agent-plan button")].find((item) => item.textContent === name)!.click(); await delay(30); });
    const lastDay = () => [...view.container.querySelectorAll(".agent-plan-day")].at(-1)!;
    assert.deepEqual(asked.map(({ expression }) => expression), ["15 7 * * *"]);
    const loading = () => view.container.querySelector(".agent-plan-week")!.hasAttribute("aria-busy");
    assert.ok(loading(), "the week says its wakes are on their way");
    await scope("All agents");
    await scope("This agent");
    await act(async () => { asked[0]!.answer(); await delay(30); });
    assert.ok(!loading(), "the first answer is enough");
    assert.equal(lastDay().querySelectorAll("i > span").length, 1);
  } finally { await view.unmount(); }
});

test("views open Memory and Settings, remember a requested tab, show the dirty mark and History carries the calendar and materials", async () => {
  resetRegistry();
  const task = agent({
    history: [
      run({ runId: "r1", ago: 20 * MIN, signal: "update", headline: "Report", summary: "Body.", artifacts: [{ kind: "file", ref: "docs/stock.md", title: "Stock table", source: "agent" }] }),
      run({ runId: "r2", ago: 30 * MIN, signal: "quiet" }),
    ],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  requestAgentPage(task.id, "memory");
  let view = await mounted(createElement(AgentsPage, {
    host, resource: task.id,
  }));
  await act(async () => { await delay(180); });
  try {
    assert.ok(view.container.querySelector(".agent-memory"), "a request opens the asked view");
    assert.equal(view.container.querySelector(".standing-more-head h2")?.textContent, "Memory", "it says its own name");
    await pressIn(view.container, ".standing-more-back");
    assert.ok(view.container.querySelector(".agent-editor"));
    const conversationTab = [...view.container.querySelectorAll<HTMLButtonElement>(".standing-view")].find((button) => button.getAttribute("aria-label") === "Conversation")!;
    await act(async () => { conversationTab.click(); await delay(30); });
    await openSettings(view.container);
    await pressIn(view.container, '[data-leads="history"]');
    const panel = view.container.querySelector(".standing-history")!;
    assert.match(panel.textContent ?? "", /Reports/);
    assert.doesNotMatch(panel.textContent ?? "", /Checks/, "checks are looked for only by whoever shows them");
    assert.match(panel.textContent ?? "", /Worth rereading/);
    assert.match(panel.textContent ?? "", /Materials/);
    assert.match(panel.textContent ?? "", /Stock table/);
    assert.ok(panel.querySelector(".standing-month"), "the calendar lives in History");
  } finally { await view.unmount(); }

  resetRegistry();
  const dirty = agent({ id: "agent-dirty", history: [] });
  fakeServer([dirty]);
  let cleared = 0;
  view = await mounted(createElement(AgentScreen, {
    host, agent: dirty, error: "Something went wrong", onDismissError: () => { cleared += 1; },
    onReview: () => undefined, settings: () => createElement("p", null, "Settings body"), settingsDirty: true,
  }));
  await act(async () => { await delay(150); });
  try {
    assert.ok(view.container.querySelector(".standing-actions[data-marked]"), "unsaved settings are marked on the sign they stand behind");
    assert.match(view.container.querySelector(".agent-notices")!.textContent ?? "", /Something went wrong/);
    const close = [...view.container.querySelectorAll<HTMLButtonElement>(".agent-notices button")].find((button) => button.getAttribute("aria-label") === "Close")!;
    await act(async () => { close.click(); await delay(10); });
    assert.equal(cleared, 1, "the page error closes");
    await openSettings(view.container);
    assert.match(view.container.querySelector(".standing-page[data-more]")!.textContent ?? "", /Settings body/);
  } finally { await view.unmount(); }
});

test("materials open from behind the three dots on a phone and an artifact brings the reader to its run", async () => {
  resetRegistry();
  const task = agent({
    history: [
      run({ runId: "r1", ago: 20 * MIN, signal: "update", headline: "Stock report", summary: "Body.", artifacts: [{ kind: "file", ref: "docs/stock.md", title: "Stock table", source: "agent" }] }),
    ],
  });
  fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    await openSettings(view.container);
    const places = [...view.container.querySelectorAll<HTMLElement>("[data-leads]")].map((row) => row.dataset.leads);
    assert.deepEqual(places, ["memory", "files", "history"], "what has no sign of its own on a phone is a row here");
    await pressIn(view.container, '[data-leads="files"]');
    const overlay = view.container.querySelector(".agent-materials-over")!;
    assert.ok(overlay, "the materials list opens");
    assert.match(overlay.textContent ?? "", /Stock table/);
    const jump = overlay.querySelector<HTMLButtonElement>(".agent-artifact-jump")!;
    await act(async () => { jump.click(); await delay(500); });
    assert.equal(view.container.querySelector(".agent-materials-over"), null, "choosing one closes the list");
    assert.ok(view.container.querySelector(".standing-landed"), "and brings its run into view");
  } finally { await view.unmount(); }
});

test("a file is looked at with what the run changed in it, and a question about it names it in the person's own words", async () => {
  resetRegistry();
  const task = agent({
    history: [
      run({ runId: "r1", ago: 20 * MIN, sessionId: "s1", signal: "update", headline: "Stock report", summary: "Body.", artifacts: [{ kind: "file", ref: "docs/stock.md", title: "Stock table", source: "agent" }] }),
    ],
  });
  fakeServer([task], { file: {
    content: "# Stock\n\n- Clay: 4\n- Glaze: 2\n- Brushes: 9\n",
    edits: [{ time: now - 19 * MIN, input: { file_path: "/tmp/pr-home/docs/stock.md", old_string: "- Glaze: 5", new_string: "- Glaze: 2" } }, { time: now, input: { file_path: "/tmp/pr-home/docs/stock.md", old_string: "- Clay: 1", new_string: "- Clay: 4" } }],
  } });
  const opened: unknown[] = [];
  const { host } = fakeHost();
  (host.navigation as { openResource(resource: unknown): void }).openResource = (resource) => { opened.push(resource); };
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    await openSettings(view.container);
    await pressIn(view.container, '[data-leads="files"]');
    const row = view.container.querySelector(".agent-materials-over .agent-artifact-row")!;
    await act(async () => { row.querySelector<HTMLButtonElement>(".agent-artifact-open")!.click(); });
    assert.deepEqual(opened, [{ scheme: "file", locator: "docs/stock.md", projectId: "pr-home", sessionId: "s1" }], "with a mouse a press opens it in the project");
    await act(async () => { buttonNamed(row, "What changed")!.click(); await delay(60); });
    const file = document.querySelector<HTMLElement>(".agent-file")!;
    assert.match(file.textContent ?? "", /Stock table.*Clay: 4.*Brushes: 9/s);
    assert.deepEqual([...file.querySelectorAll("ins")].map((words) => words.textContent), ["Glaze: 2"], "only what this very run wrote");
    assert.match(file.querySelector<HTMLAnchorElement>("a.standing-sign")!.href, /path=docs%2Fstock\.md&sessionId=s1&download=1$/);
    await act(async () => { buttonNamed(file, "Ask about the file")!.click(); await delay(60); });
    assert.equal(document.querySelector(".agent-file"), null);
    assert.equal(view.container.querySelector(".agent-materials-over"), null, "the conversation is in sight again");
    assert.equal(view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!.value, "docs/stock.md: ");
  } finally { await view.unmount(); }
});

test("the composer keeps a note for the next wake and dropped files land in it", async () => {
  resetRegistry();
  const task = agent({ history: [run({ runId: "r1", ago: 30 * MIN, signal: "update", headline: "Stock", summary: "Fine." })] });
  const writes = fakeServer([task], { upload: true });
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const add = view.container.querySelector<HTMLButtonElement>(".standing-compose .composer-add-trigger")!;
    await act(async () => { add.click(); await delay(10); });
    const later = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => /With the next check/.test(item.textContent ?? ""))!;
    await act(async () => { later.click(); await delay(10); });
    const box = view.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!;
    await act(async () => { typeInto(box, "Check the supplier"); await delay(0); });
    await act(async () => { view.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(80); });
    assert.deepEqual(writes.find((write) => write.url.endsWith("/next-wake"))!.body, { text: "Check the supplier" });
    assert.equal(writes.some((write) => write.url.endsWith("/run")), false, "a note for the next wake is not a message");
    const note = view.container.querySelector(".standing-waits")!;
    assert.match(note.textContent ?? "", /Check the supplier.*Will read/);
    await act(async () => { buttonNamed(note, "Remove")!.click(); await delay(60); });
    assert.equal(writes.some((write) => write.url.includes("/next-wake/") && write.method === "DELETE"), true);

    const file = new dom.File(["hello"], "notes.txt", { type: "text/plain" }) as unknown as File;
    const drag = new window.Event("dragenter", { bubbles: true, cancelable: true }) as unknown as Event & { dataTransfer: unknown };
    const drop = new window.Event("drop", { bubbles: true, cancelable: true }) as unknown as Event & { dataTransfer: unknown };
    const transfer = { types: ["Files"], files: [file], dropEffect: "none" };
    Object.defineProperty(drag, "dataTransfer", { value: transfer });
    Object.defineProperty(drop, "dataTransfer", { value: transfer });
    const screen = view.container.querySelector(".standing")!;
    await act(async () => { screen.dispatchEvent(drag); await delay(0); screen.dispatchEvent(drop); await delay(80); });
    assert.ok(writes.some((write) => write.url === "/api/files/upload"), "the dropped file uploads into the composer");
    assert.match(view.container.querySelector(".standing-compose form")?.textContent ?? "", /notes\.txt/);
  } finally { await view.unmount(); }
});

test("the agent's own stylesheet stays tokens-only under its kind with no outer margins or !important", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../widgets/standing-agent.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, "no hex colours");
  assert.doesNotMatch(css, /!important/);
  assert.doesNotMatch(css, /var\(--(radius|radius-sm|radius-md|radius-lg|radius-xl|fg|danger|warning|success|info|border-subtle)\)/);
  const withoutKeyframes = css.replace(/@keyframes[^{]+\{(?:[^{}]|\{[^{}]*\})*\}/g, "");
  const selectors = withoutKeyframes.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}]+(?=\{)/g) ?? [];
  for (const selector of selectors.map((value) => value.trim())) {
    if (selector.startsWith("@")) continue;
    assert.match(selector, /^\.standing\[data-kind="agent"\]/, `"${selector}" stays under the agent kind`);
  }
  const hoverOutside = withoutKeyframes.replace(/@media \(hover: hover\) \{[\s\S]*?\}\s*\}/g, "");
  assert.doesNotMatch(hoverOutside, /:hover/);
});

test("a report that comes while its page is open is read there: the agent's row stops saying it is new", async () => {
  resetRegistry();
  const first = run({ runId: "r-first", ago: 30 * MIN, signal: "update", headline: "First", summary: "The first one." });
  const task = agent({ seenAt: first.finishedAt!, history: [first] });
  fakeServer([task]);
  const phase = () => agentLive(agentsSnapshot().agents!.find(({ id }) => id === task.id)!).phase;
  const view = await mounted(createElement(AgentsPage, { host: fakeHost().host, resource: task.id }));
  try {
    await act(async () => { await delay(150); });
    assert.equal(phase(), "idle");

    const second = run({ runId: "r-second", ago: 5 * MIN, signal: "update", headline: "Second", summary: "The second one." });
    task.history = [second, first];
    await act(async () => { await refreshAgents(); await delay(50); });
    assert.equal(phase(), "unread");
    assert.ok(turnWith(view.container, "Second"), "it stands on the open page");

    await act(async () => { await delay(1_300); });
    assert.equal(task.seenAt, second.finishedAt);
    assert.equal(phase(), "idle");
  } finally {
    await view.unmount();
  }
});

test("what the page showed is read, though the list of agents has not heard of it yet", async () => {
  resetRegistry();
  const first = run({ runId: "r-first", ago: 30 * MIN, signal: "update", headline: "First" });
  const task = agent({ seenAt: first.finishedAt!, history: [first] });
  const writes = fakeServer([task]);
  putAgent(structuredClone(task));
  agentStream(task).seen(now - 3 * MIN);
  await delay(20);
  assert.deepEqual(writes.filter(({ url }) => url.endsWith("/seen")).map(({ body }) => body.at), [now - 3 * MIN]);
});
