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
const { default: AgentsPage } = await import("../widgets/AgentsPage.tsx");
const { default: AgentScreen } = await import("../widgets/AgentScreen.tsx");
const { resetAgentStreams } = await import("../widgets/agentStanding.ts");
const { requestAgentPage } = await import("../widgets/agentsStore.ts");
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
    writes.push({ url, method, body });
    if (url === "/api/files/upload") return response({ ok: true });
    const task = tasks.find((item) => url.includes(`/${item.id}/`)) ?? tasks[0]!;
    if (url.endsWith("/run")) return options.run ? options.run(body) : response(task);
    if (url.endsWith("/stop")) return response({ stopped: 1 });
    if (url.endsWith("/seen")) { task.seenAt = Math.max(task.seenAt ?? 0, Number(body.at ?? 0)); return response(task); }
    if (url.endsWith("/feedback")) {
      const id = /runs\/([^/]+)\/feedback/.exec(url)?.[1];
      const target = task.history?.find((item) => item.runId === id);
      if (target) target.feedback = body.verdict === null ? undefined : { verdict: body.verdict as "up" | "down", ...(body.note ? { note: String(body.note) } : {}), at: Date.now(), delivered: false };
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

test("reports show two paragraphs behind More, quiet neighbours fold, and short talk answers carry no thumbs", async () => {
  resetRegistry();
  const task = agent({
    history: [
      run({ runId: "r-short", ago: 10 * MIN, trigger: "manual", input: "Any mugs?", signal: "update", summary: "Yes, forty in stock." }),
      run({ runId: "r-report", ago: 30 * MIN, signal: "alert", headline: "Mugs run out Friday", summary: "Fourteen left.\n\nA delivery slips to Monday.\n\nEverything else lasts the month." }),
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
    const report = [...view.container.querySelectorAll(".standing-report")].find((entry) => /Mugs run out Friday/.test(entry.textContent ?? ""))!;
    assert.equal(report.querySelectorAll(".standing-report-body").length, 2, "two paragraphs stand in view");
    const more = buttonNamed(report, "More")!;
    assert.ok(more, "the rest waits behind More");
    await act(async () => { more.click(); await delay(10); });
    assert.equal(report.querySelectorAll(".standing-report-body").length, 3, "More opens the rest");
    assert.ok(report.querySelector(".standing-verdict"), "a report today offers the two thumbs");

    const short = [...view.container.querySelectorAll(".standing-report")].find((entry) => /forty in stock/.test(entry.textContent ?? ""))!;
    assert.equal(short.querySelector(".standing-verdict"), null, "a short answer in a talk carries no thumbs");
    assert.equal(short.querySelector(".standing-headline"), null, "and no headline");

    const quiet = view.container.querySelector<HTMLButtonElement>(".standing-fold")!;
    assert.match(quiet.textContent ?? "", /Checks: 3/);
    assert.match(quiet.textContent ?? "", /nothing changed/);
    assert.equal(view.container.querySelector(".standing-time"), null, "the quiet fold names its own hours");
    await act(async () => { quiet.click(); await delay(10); });
    assert.equal(view.container.querySelectorAll(".standing-quiet-list li").length, 3);
  } finally {
    await view.unmount();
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
    const byHead = (text: string) => [...view.container.querySelectorAll(".standing-report")].find((entry) => entry.textContent?.includes(text))!;
    const up = byHead("Stock is fine");
    const useful = [...up.querySelectorAll<HTMLButtonElement>(".standing-verdict .standing-act")].find((button) => button.getAttribute("aria-label") === "Useful")!;
    await act(async () => { useful.click(); await delay(50); });
    assert.equal(useful.getAttribute("aria-pressed"), "true", "the thumb fills");
    assert.equal(view.container.querySelector(".standing-feedback-ask"), null, "useful asks nothing");
    assert.equal(writes.find((write) => write.url.endsWith("/runs/r1/feedback"))!.body.verdict, "up");

    const down = byHead("Delivery late");
    const notUseful = [...down.querySelectorAll<HTMLButtonElement>(".standing-verdict .standing-act")].find((button) => button.getAttribute("aria-label") === "Not useful")!;
    await act(async () => { notUseful.click(); await delay(50); });
    const ask = down.querySelector(".standing-feedback-ask")!;
    assert.match(ask.textContent ?? "", /What should change\?/);
    assert.deepEqual([...ask.querySelectorAll("button")].map((button) => button.textContent), ["Shorter", "Only when there’s news", "Less often", "Nothing"]);
    assert.match(view.container.querySelector<HTMLTextAreaElement>(".lean-composer textarea")!.placeholder, /Say what should change/);

    const box = view.container.querySelector<HTMLTextAreaElement>(".lean-composer textarea")!;
    await act(async () => { typeInto(box, "Send only when stock runs out"); await delay(0); });
    await act(async () => { view.container.querySelector<HTMLFormElement>(".lean-composer")!.requestSubmit(); await delay(80); });
    assert.equal(writes.some((write) => write.url.endsWith("/run")), false, "the note starts no run");
    const noteWrite = writes.filter((write) => write.url.endsWith("/runs/r2/feedback")).at(-1)!;
    assert.deepEqual(noteWrite.body, { verdict: "down", note: "Send only when stock runs out" });
    assert.match(down.textContent ?? "", /Not useful\. Send only when stock runs out I’ll take that into account/);
    assert.equal(down.querySelector(".standing-feedback-ask"), null, "the question closes after the note");
    assert.equal(box.value, "");

    const third = byHead("Posters low");
    const thirdDown = [...third.querySelectorAll<HTMLButtonElement>(".standing-verdict .standing-act")].find((button) => button.getAttribute("aria-label") === "Not useful")!;
    await act(async () => { thirdDown.click(); await delay(50); });
    const shorter = [...third.querySelectorAll<HTMLButtonElement>(".standing-feedback-ask button")].find((button) => button.textContent === "Shorter")!;
    await act(async () => { shorter.click(); await delay(80); });
    assert.match(third.textContent ?? "", /Not useful\. Shorter I’ll take that into account/);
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
      const report = [...view.container.querySelectorAll(".standing-report")].find((entry) => /Old report/.test(entry.textContent ?? ""))!;
      assert.ok(report, "the archived report is in today's stream");
      const down = [...report.querySelectorAll<HTMLButtonElement>(".standing-verdict .standing-act")].find((button) => button.getAttribute("aria-label") === "Not useful")!;
      assert.ok(down, "a report today still offers its thumbs");
      await act(async () => { down.click(); await delay(60); });
      const nothing = [...report.querySelectorAll<HTMLButtonElement>(".standing-feedback-ask button")].find((button) => button.textContent === "Nothing")!;
      await act(async () => { nothing.click(); await delay(100); });
      assert.equal(writes.some((write) => write.url.endsWith("/runs/r-old/feedback")), true, "feedback is sent for the archived run");
      const record = [...report.querySelectorAll<HTMLElement>(".standing-record")].map((item) => item.textContent).join(" ");
      assert.match(record, /Not useful\./, "and the result stays on the page without the run in the store");
    } finally {
      await view.unmount();
    }
  } finally {
    archive.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("needs stand at the head of today, keep their file, answer in place and drop the count at once", async () => {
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
  fakeServer([task], {
    run: () => runFail ? response({ error: "unavailable", message: "The agent could not start" }, 503) : response(task),
  });
  const { host } = fakeHost();
  const view = await mounted(createElement(AgentsPage, { host, resource: task.id }));
  await act(async () => { await delay(180); });
  try {
    const needs = view.container.querySelector(".standing-needs")!;
    assert.equal(needs.getAttribute("aria-label"), "Waiting for you");
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /2 requests/);
    const firstRow = view.container.querySelector(".standing-row[data-kind='needs']")!;
    assert.equal(firstRow.parentElement!.firstElementChild === firstRow || firstRow.previousElementSibling?.classList.contains("standing-date"), true,
      "the needs stand at the head of today");
    assert.match(needs.textContent ?? "", /Letter to the pottery/, "the file it is about is under the note");
    const openFold = [...needs.querySelectorAll<HTMLButtonElement>(".standing-fold")].find((button) => /Approve the letter/.test(button.textContent ?? ""))!;
    assert.equal(openFold.getAttribute("aria-expanded"), "true");
    const folded = [...needs.querySelectorAll<HTMLButtonElement>(".standing-fold")].find((button) => /Rotate the shop key/.test(button.textContent ?? ""))!;
    assert.equal(folded.getAttribute("aria-expanded"), "false", "other needs wait folded with their date");

    const send = buttonNamed(needs, "Go ahead")!;
    await act(async () => { send.click(); await delay(60); });
    assert.match(needs.textContent ?? "", /Your answer didn’t get through/);
    assert.equal(task.history?.find((item) => item.runId === runId)?.needs?.find((need) => /Approve the letter/.test(need.text))?.done, undefined,
      "an answer the agent never heard leaves the request open");
    assert.ok(buttonNamed(needs, "Try again"));
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /2 requests/, "and still counted");

    runFail = false;
    await act(async () => { buttonNamed(needs, "Try again")!.click(); await delay(80); });
    assert.match(needs.textContent ?? "", /You said yes at/);
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /1 requests/, "the count drops at once");
    assert.match(needs.textContent ?? "", /Approve the letter to the pottery/, "its words stay");
    assert.match(needs.textContent ?? "", /Letter to the pottery/, "and its file stays");

    const done = [...needs.querySelectorAll<HTMLButtonElement>(".standing-need-body button")].find((button) => button.textContent === "Done")!;
    assert.ok(done, "opening the folded need shows its action");
    await act(async () => { done.click(); await delay(50); });
    assert.match(needs.textContent ?? "", /Rotate the shop key/);
    await act(async () => { buttonNamed(needs, "Undo")?.click(); await delay(0); });
    // A report link goes to the report that asked.
    const link = [...needs.querySelectorAll<HTMLButtonElement>(".standing-link")].find((button) => /Asked/.test(button.textContent ?? ""))!;
    await act(async () => { link.click(); await delay(350); });
    assert.ok(view.container.querySelector(".standing-landed"), "the asked report is brought into view");
  } finally {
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
    const failed = [...view.container.querySelectorAll(".standing-report")].find((entry) => /Could not check stock/.test(entry.textContent ?? ""))!;
    assert.match(failed.textContent ?? "", /The supplier sheet did not open\./);
    assert.match(failed.textContent ?? "", /Continues from here at/);
    assert.doesNotMatch(failed.textContent ?? "", /HTTP 503/, "a raw error stays out of the report");
    await act(async () => { failed.querySelector<HTMLButtonElement>(".standing-details-toggle")!.click(); await delay(10); });
    assert.match(failed.querySelector(".standing-work")?.textContent ?? "", /HTTP 503: sheet is unavailable/);
    assert.doesNotMatch(failed.querySelector(".standing-work")?.textContent ?? "", /tokens|cost|\$/);
    await act(async () => { buttonNamed(failed, "Try now")!.click(); await delay(30); });
    assert.ok(writes.some((write) => write.url.endsWith("/run")), "Try now starts the run again");
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /Waiting for you/);

    const needs = view.container.querySelector(".standing-needs")!;
    await act(async () => { buttonNamed(needs, "Decline")!.click(); await delay(100); });
    assert.match(needs.textContent ?? "", /You declined at/);
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /Will try again/);
    const undo = buttonNamed(needs, "Undo")!;
    assert.ok(undo);
    await act(async () => { undo.click(); await delay(80); });
    assert.match(needs.textContent ?? "", /Stop selling posters\?/);
    assert.ok(buttonNamed(needs, "Go ahead"), "Undo brings the request back");
  } finally {
    await view.unmount();
  }
});

test("paused, draft and first days show their own end states; repository agents carry a tag", async () => {
  resetRegistry();
  const pausedTask = agent({ id: "agent-paused", enabled: false, updatedAt: now - 2 * 24 * HOUR, history: [run({ runId: "p1", ago: 3 * 24 * HOUR, headline: "Old news" })] });
  fakeServer([pausedTask]);
  const { host } = fakeHost();
  let view = await mounted(createElement(AgentsPage, { host, resource: pausedTask.id }));
  await act(async () => { await delay(150); });
  try {
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /Paused since/);
    assert.match(view.container.querySelector(".standing-paused")!.textContent ?? "", /Scheduled checks are paused/);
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
    assert.match(view.container.querySelector(".standing-paused")!.textContent ?? "", /not active yet/);
    assert.ok(buttonNamed(view.container, "Activate"));
  } finally { await view.unmount(); }

  resetRegistry();
  const newTask = agent({ id: "agent-new", history: [], nextRunAt: now + 24 * HOUR, description: "Watches prices every morning.", source: "loop-file", ...({ trustState: "trusted-current-version" } as object) });
  const writes = fakeServer([newTask]);
  view = await mounted(createElement(AgentsPage, { host, resource: newTask.id }));
  await act(async () => { await delay(150); });
  try {
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /Repository/);
    assert.match(view.container.querySelector(".standing-said")?.textContent ?? "", /Watches prices every morning\./);
    const replies = [...view.container.querySelectorAll<HTMLButtonElement>(".standing-reply")];
    assert.equal(replies.length, 2, "a first day offers two replies");
    const box = view.container.querySelector<HTMLTextAreaElement>(".lean-composer textarea")!;
    await act(async () => { replies[0]!.click(); await delay(80); });
    assert.match(String(writes.find((write) => write.url.endsWith("/run"))?.body.input ?? ""), /Check now/);
    assert.equal(box.value, "");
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
    const memoryTab = [...view.container.querySelectorAll<HTMLButtonElement>(".standing-view")].find((button) => button.textContent === "Memory")!;
    assert.equal(memoryTab.getAttribute("aria-current"), "page", "a request opens the asked view");
    assert.ok(view.container.querySelector(".agent-memory"));
    const settingsTab = [...view.container.querySelectorAll<HTMLButtonElement>(".standing-view")].find((button) => button.textContent === "Settings")!;
    await act(async () => { settingsTab.click(); await delay(30); });
    assert.ok(view.container.querySelector(".agent-settings"));
    const conversationTab = [...view.container.querySelectorAll<HTMLButtonElement>(".standing-view")].find((button) => button.textContent === "Conversation")!;
    await act(async () => { conversationTab.click(); await delay(30); });
    const historyButton = view.container.querySelector<HTMLButtonElement>(".standing-actions .ui-icon-btn")!;
    await act(async () => { historyButton.click(); await delay(60); });
    const panel = view.container.querySelector(".standing-history")!;
    assert.match(panel.textContent ?? "", /Reports/);
    assert.match(panel.textContent ?? "", /Checks/);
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
    onReview: () => undefined, settings: createElement("p", null, "Settings body"), settingsDirty: true,
  }));
  await act(async () => { await delay(150); });
  try {
    assert.ok(view.container.querySelector(".standing")!.classList.contains("agent-settings-dirty"));
    assert.match(view.container.querySelector(".agent-notices")!.textContent ?? "", /Something went wrong/);
    const close = [...view.container.querySelectorAll<HTMLButtonElement>(".agent-notices button")].find((button) => button.getAttribute("aria-label") === "Close")!;
    await act(async () => { close.click(); await delay(10); });
    assert.equal(cleared, 1, "the page error closes");
    const settingsTab = [...view.container.querySelectorAll<HTMLButtonElement>(".standing-view")].find((button) => button.textContent === "Settings")!;
    await act(async () => { settingsTab.click(); await delay(20); });
    assert.match(view.container.querySelector(".agent-settings-dirty-note")?.textContent ?? "", /Unsaved changes/);
  } finally { await view.unmount(); }
});

test("materials open from the menu on a phone and an artifact brings the reader to its run", async () => {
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
    const moreButton = view.container.querySelector<HTMLButtonElement>('.standing-actions button[aria-label="More"]')!;
    await act(async () => { moreButton.click(); await delay(20); });
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent ?? "");
    assert.ok(items.some((text) => /Materials/.test(text)), "Materials is offered when the side column has no room");
    assert.ok(!items.some((text) => /Memory|Settings|Conversation/.test(text)), "the three views are not in the menu");
    const artifacts = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => /Materials/.test(item.textContent ?? ""))!;
    await act(async () => { artifacts.click(); await delay(60); });
    const overlay = view.container.querySelector(".agent-materials-over")!;
    assert.ok(overlay, "the materials list opens");
    assert.match(overlay.textContent ?? "", /Stock table/);
    const jump = overlay.querySelector<HTMLButtonElement>(".agent-artifact-jump")!;
    await act(async () => { jump.click(); await delay(500); });
    assert.equal(view.container.querySelector(".agent-materials-over"), null, "choosing one closes the list");
    assert.ok(view.container.querySelector(".standing-landed"), "and brings its run into view");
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
    const add = view.container.querySelector<HTMLButtonElement>(".lean-composer-add")!;
    await act(async () => { add.click(); await delay(10); });
    const later = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => /With the next check/.test(item.textContent ?? ""))!;
    await act(async () => { later.click(); await delay(10); });
    const box = view.container.querySelector<HTMLTextAreaElement>(".lean-composer textarea")!;
    await act(async () => { typeInto(box, "Check the supplier"); await delay(0); });
    await act(async () => { view.container.querySelector<HTMLFormElement>(".lean-composer")!.requestSubmit(); await delay(80); });
    assert.deepEqual(writes.find((write) => write.url.endsWith("/next-wake"))!.body, { text: "Check the supplier" });
    assert.equal(writes.some((write) => write.url.endsWith("/run")), false, "a note for the next wake is not a message");
    const note = view.container.querySelector(".standing-record")!;
    assert.match(note.textContent ?? "", /Will read.*Check the supplier/);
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
    assert.match(view.container.querySelector(".lean-composer")?.textContent ?? "", /notes\.txt/);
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
