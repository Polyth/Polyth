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
const { getUiSettings, setUiSettings } = await import("../../../apps/web/src/uiPrefs.ts");
const { default: AgentsPage } = await import("../widgets/AgentsPage.tsx");
const { default: AgentScreen } = await import("../widgets/AgentScreen.tsx");
const { api } = await import("@polyth/session/web-api");
const { agentStream, resetAgentStreams } = await import("../widgets/agentStanding.ts");
const { agentLive } = await import("../widgets/agentLive.ts");
const { agentsSnapshot, putAgent, refreshAgents, requestAgentPage } = await import("../widgets/agentsStore.ts");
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

test("the planner stands beside the conversation: one sign in the head, the conversation kept under it", async () => {
  resetRegistry();
  const task = agent({
    nextWake: [{ id: "n1", text: "Look at the new prices", at: Date.now(), by: "user" }],
    history: [run({ runId: "r1", ago: 1, signal: "update", trigger: "schedule", headline: "Prices fell", summary: "Body." })],
  });
  const writes = fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    assert.deepEqual(signs(view.container).map((sign) => sign.getAttribute("aria-label")), ["Conversation", "Planner"]);
    const talk = view.container.querySelector(".standing-talk")!;
    await act(async () => { signs(view.container)[1]!.click(); await delay(60); });
    const plan = view.container.querySelector(".agent-plan")!;
    assert.ok(plan, "the planner opens");
    assert.equal(view.container.querySelector(".standing-talk"), talk, "the conversation is not drawn anew");
    assert.ok(talk.hasAttribute("inert"), "and cannot be reached under it");
    assert.equal(plan.querySelectorAll(".agent-plan-day").length, 7);
    assert.match(plan.querySelector(".agent-plan-tasks li")!.textContent ?? "", /Look at the new prices/);
    await act(async () => { plan.querySelector<HTMLButtonElement>(".agent-plan-tasks li button")!.click(); await delay(40); });
    assert.ok(writes.some(({ url }) => url.endsWith("/next-wake/n1")), "a task is taken back");
    const done = [...plan.querySelectorAll<HTMLButtonElement>("button.agent-plan-what")].find((row) => /Prices fell/.test(row.textContent ?? ""))!;
    await act(async () => { done.click(); await delay(60); });
    assert.equal(view.container.querySelector(".agent-plan"), null, "what was done leads to its report");
    assert.equal(signs(view.container)[0]!.getAttribute("aria-current"), "page");
    assert.ok(!talk.hasAttribute("inert"));
  } finally { await view.unmount(); }
});

test("what the agent always looks after opens for change with a press, and only there can it be taken off", async () => {
  resetRegistry();
  localStorage.clear();
  const duties = [{ id: "d1", text: "Backups run", at: 1, by: "user" as const }, { id: "d2", text: "The site is up", at: 2, by: "agent" as const }];
  const task = agent({ duties, manualOnly: true, nextRunAt: null });
  const writes = fakeServer([task]);
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    await act(async () => { signs(view.container)[1]!.click(); await delay(60); });
    const list = view.container.querySelector(".agent-plan-always")!;
    const rows = () => [...list.querySelectorAll<HTMLButtonElement>(".agent-plan-duty")];
    assert.deepEqual(rows().map((row) => row.querySelector("span")!.firstChild!.textContent), ["Backups run", "The site is up"]);
    assert.match(list.textContent ?? "", /does not wake by itself/, "the list alone wakes nobody");
    assert.equal(list.querySelector('button[aria-label="Remove “Backups run”"]'), null, "nothing is taken off by a slip");

    await act(async () => { rows()[0]!.click(); await delay(20); });
    assert.equal(list.querySelector<HTMLTextAreaElement>("li textarea")!.value, "Backups run");
    await act(async () => { list.querySelector("li textarea")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event); await delay(20); });
    assert.equal(rows().length, 2, "Escape leaves the words as they were");
    await act(async () => { rows()[0]!.click(); await delay(20); });
    await act(async () => { list.querySelector<HTMLButtonElement>('button[aria-label="Remove “Backups run”"]')!.click(); await delay(40); });
    assert.deepEqual(writes.filter(({ url }) => url.includes("/duties")).map(({ url }) => url.split("/duties")[1]), ["/d1"]);
    assert.deepEqual(rows().map((row) => row.querySelector("span")!.firstChild!.textContent), ["The site is up"]);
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
    await act(async () => { signs(view.container)[1]!.click(); await delay(60); });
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
