// A letter on the agent's page, mounted for real against a server that keeps
// it: sent as it is seen, rewritten by words of its own, changed by hand,
// taken back, and one short line once it has gone.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { JsonObject, PermissionInputDto, PermissionInputVersion } from "@polyth/contracts";
import type { AgentRunLetterDto, ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://127.0.0.1:4400/", width: 1280, height: 900 });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window, document: dom.document as unknown as Document,
  localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, HTMLInputElement: dom.HTMLInputElement, Element: dom.Element, Node: dom.Node, File: dom.File, Event: dom.Event,
  getComputedStyle: (element: Element) => (dom as unknown as { getComputedStyle(el: Element): CSSStyleDeclaration }).getComputedStyle(element),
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
const { resetAgentStreams } = await import("../widgets/agentStanding.ts");
const { forgetLetters } = await import("../widgets/AgentLetter.tsx");
const { answerStanding } = await import("./fakeStanding.ts");

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const response = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const now = Date.now();
const MAIL = "google_gmail_send";
const EDITABLE = ["to", "cc", "bcc", "subject", "body", "html", "attachments"];
const FIRST = { to: ["ada@example.com", "bob@example.com"], subject: "The plan", body: "Hello! I send the plan, it is attached.", attachments: ["docs/plan.pdf"] };

let turn = 0;
/** An agent at work whose letter waits, on a server that does what the real one does with it. */
async function page(letterOver: Partial<AgentRunLetterDto> = {}, taskOver: Partial<ScheduleTaskDto> = {}) {
  localStorage.clear();
  resetAgentStreams();
  forgetLetters();
  publishProjectList(beginProjectListRequest(), []);
  activateProject(null);
  applyProjectUpsert({ id: "pr-home", name: "Home", path: "/tmp/pr-home", createdAt: 1 });
  activateProject("pr-home");
  turn += 1;
  const sessionId = `s-letter-${turn}`;
  const letter: AgentRunLetterDto = { id: "r1", request: "r1", tool: MAIL, to: FIRST.to, subject: FIRST.subject, state: "asked", at: now - 60_000, ...letterOver };
  const run: ScheduleRunDto = {
    runId: "run-1", startedAt: now - 120_000, status: "running", trigger: "schedule", sessionId, letters: [letter],
    waiting: [{ requestId: "r1", kind: "permission", title: "gmail", since: now - 60_000 }],
  };
  const task: ScheduleTaskDto = {
    id: `agent-${turn}`, projectId: "pr-home", title: "Secretary", prompt: "Mail.", kind: "every", everyMinutes: 60, enabled: true, createdAt: 1, updatedAt: 1,
    nextRunAt: now + 3_600_000, runs: 1, target: { mode: "dedicated-session" }, seenAt: now, history: [run], ...taskOver,
  };
  const events: Array<{ seq: number }> = [];
  const log = (type: string, data: object): void => { events.push(Object.assign({ seq: events.length + 1 }, { id: `e${events.length + 1}`, sessionId, time: now - 60_000 + events.length, v: 1, type, data })); };
  const versions: PermissionInputVersion[] = [{ by: "agent", at: 1, input: FIRST }];
  const input: PermissionInputDto = { requestId: "r1", tool: MAIL, input: { action: "send", ...FIRST }, revision: 1, editable: EDITABLE, versions, current: 0 };
  log("permission/requested", { requestId: "r1", permission: MAIL, tool: MAIL, patterns: ["*"], outgoing: { undo: "none" } });
  const writes: Array<{ url: string; body: JsonObject }> = [];
  const server = { refuse: null as string | null };
  globalThis.fetch = (async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = String(target);
    const body = init?.body ? JSON.parse(String(init.body)) as JsonObject : {};
    const standing = await answerStanding([task], target, now);
    if (standing) return standing;
    if (url === "/api/schedule" || url.startsWith("/api/schedule?")) return response({ tasks: [task], loopErrors: [] });
    if (url === "/api/schedule/sources") return response([]);
    if (url.startsWith(`/api/sessions/${sessionId}/events/forward`)) {
      const after = Number(new URL(url, "http://x").searchParams.get("afterSeq"));
      return response({ events: events.filter((event) => event.seq > after), cursor: events.at(-1)?.seq ?? after, highWater: events.at(-1)?.seq ?? after, complete: true });
    }
    if (url.startsWith(`/api/sessions/${sessionId}/events`)) return response(events);
    const asked = /\/permissions?\/([^/?]+)(\/input|\/hold)?/.exec(url);
    if (asked && (init?.method ?? "GET") === "GET") return response(input);
    writes.push({ url, body });
    if (asked && server.refuse) return response({ error: server.refuse, message: server.refuse }, 409);
    if (asked?.[2] === "/input") {
      const next = typeof body.version === "number" ? versions[body.version]!.input : { ...versions[input.current!]!.input, ...body.input as JsonObject };
      if (typeof body.version === "number") input.current = body.version;
      else { versions.push({ by: "person", at: 2, input: next }); input.current = versions.length - 1; }
      input.input = { action: "send", ...next };
      input.revision += 1;
      log("permission/edited", { requestId: asked[1]! });
      return response(input);
    }
    if (asked?.[2] === "/hold") { log("permission/hold-cancelled", { requestId: asked[1]!, reason: "person" }); return response({}); }
    if (asked && body.reply === "once") { log("permission/held", { requestId: asked[1]!, until: Date.now() + 9_000 }); return response({}); }
    if (asked) { log("permission/resolved", { requestId: asked[1]!, reply: "reject", ...(body.revise ? { revise: body.revise } : {}) }); return response({}); }
    return response(task);
  }) as typeof fetch;
  const host = {
    ui: { Slot: () => null }, store: { subscribe: () => () => {}, getSnapshot: () => ({ activePage: null }) },
    navigation: { openPage: () => true, closePage: () => {}, openResource: () => {}, openSettingsPage: () => {} },
    conversation: { openSession: async () => {} }, sessions: { get: () => undefined, subscribe: () => () => {} },
  } as unknown as WebPackageHost;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(AgentsPage, { host, resource: task.id })); await delay(20); });
  await act(async () => { await delay(300); });
  const row = () => container.querySelector<HTMLElement>('.standing-row[data-kind="letter"]')!;
  const button = (name: string, within: ParentNode = row()) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent ?? "").trim() === name);
  return {
    container, row, button, writes, server, log, input, versions, task,
    chips: () => [...row().querySelectorAll(".standing-reply")].map((one) => one.textContent),
    letter: () => row().querySelector<HTMLElement>(".agent-letter")!,
    box: () => container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!,
    press: async (name: string, within?: ParentNode) => { const found = button(name, within ?? row()); assert.ok(found, `"${name}" is there`); await act(async () => { found.click(); await delay(120); }); },
    say: async (words: string) => {
      await act(async () => { type(container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!, words); await delay(0); });
      await act(async () => { container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(120); });
    },
    close: async () => { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

function type(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
}

test("a letter is read whole and exactly that is let out; it can be taken back while it waits", async () => {
  const view = await page();
  try {
    const text = view.row().textContent ?? "";
    for (const part of ["ada@example.com, bob@example.com", "The plan", "Hello! I send the plan, it is attached.", "plan.pdf"]) assert.ok(text.includes(part), part);
    assert.equal(view.container.querySelectorAll('.standing-row[data-kind="request"]').length, 0, "it is asked for once");
    assert.deepEqual(view.chips(), ["Send", "Change", "Don't send"]);
    assert.equal(view.row().querySelectorAll("[data-main]").length, 1);
    await view.press("Send");
    assert.deepEqual(view.writes.at(-1)!.body, { reply: "once", revision: 1 });
    assert.equal(view.letter().dataset.state, "held");
    assert.match(view.row().textContent ?? "", /\d+/, "the seconds are told");
    assert.deepEqual(view.chips(), []);
    assert.equal(view.container.querySelectorAll(".standing-you").length, 0, "the press is no message");
    await view.press("Cancel sending");
    assert.match(view.writes.at(-1)!.url, /\/hold$/);
    assert.deepEqual(view.writes.at(-1)!.body, { action: "cancel" });
    assert.equal(view.letter().dataset.state, "open");
    assert.deepEqual(view.chips(), ["Send", "Change", "Don't send"], "and nothing goes without a new press");
  } finally { await view.close(); }
});

test("words for the letter go to the letter alone; when they do not arrive they come back", async () => {
  const view = await page();
  try {
    await view.press("Change");
    assert.ok(view.row().querySelector("[data-aimed]"), "the letter is marked");
    assert.deepEqual(view.chips(), []);
    assert.match(view.container.querySelector(".standing-compose .composer-mode-chip")!.textContent ?? "", /Change the letter/);
    assert.equal(view.box().placeholder, "What should be different?");
    view.server.refuse = "unavailable";
    await view.say("Shorter, please");
    assert.equal(view.box().value, "Shorter, please", "nothing is lost");
    assert.ok(view.container.querySelector(".standing-compose .composer-mode-chip"), "and it is still about the letter");
    view.server.refuse = null;
    await view.say("Shorter, please");
    assert.deepEqual(view.writes.at(-1)!.body, { reply: "reject", revise: "Shorter, please" });
    assert.equal(view.writes.some(({ url }) => url.endsWith("/run")), false, "the agent gets no message");
    assert.equal(view.container.querySelectorAll(".standing-you").length, 0, "nor does the conversation");
    assert.equal(view.letter().dataset.state, "rewriting");
    assert.match(view.row().textContent ?? "", /I send the plan/, "its words stay while it is written anew");
    assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /Rewriting the letter/);
    assert.ok(!view.container.querySelector(".standing-compose .composer-mode-chip"), "the next words are for the agent again");
    // The agent's new wording takes the place of the old one.
    const next = { ...FIRST, body: "Hello! The plan is attached, please answer by 11:00." };
    view.versions.push({ by: "agent", words: "Shorter, please", at: 3, input: next });
    Object.assign(view.input, { requestId: "r2", input: { action: "send", ...next }, revision: 2, current: 1 });
    view.log("permission/requested", { requestId: "r2", permission: MAIL, tool: MAIL, patterns: ["*"], outgoing: { undo: "none" }, revises: "r1" });
    const { refreshBackgroundSession } = await import("../../../apps/web/src/init.ts");
    await act(async () => { await refreshBackgroundSession(view.task.history![0]!.sessionId!); await delay(120); });
    assert.equal(view.container.querySelectorAll('.standing-row[data-kind="letter"]').length, 1);
    assert.match(view.row().textContent ?? "", /answer by 11:00/);
    assert.match(view.row().querySelector("mark")!.textContent ?? "", /11:00/, "what is new is marked");
    assert.ok(view.button("version 2"));
    await view.press("Send");
    assert.deepEqual(view.writes.at(-1), { url: `/api/sessions/${view.task.history![0]!.sessionId}/permission/r2`, body: { reply: "once", revision: 2 } });
  } finally { await view.close(); }
});

test("a letter answered elsewhere lets go of the composer", async () => {
  const view = await page();
  try {
    await view.press("Change");
    assert.ok(view.container.querySelector(".standing-compose .composer-mode-chip"));
    view.log("permission/resolved", { requestId: "r1", reply: "reject" });
    const { refreshBackgroundSession } = await import("../../../apps/web/src/init.ts");
    await act(async () => { await refreshBackgroundSession(view.task.history![0]!.sessionId!); await delay(120); });
    assert.ok(!view.container.querySelector(".standing-compose .composer-mode-chip"));
    assert.ok(!view.row().querySelector("[data-aimed]"));
    assert.deepEqual(view.chips(), []);
  } finally { await view.close(); }
});

test("it is changed by hand where it stands, says what is wrong, and an earlier version comes back", async () => {
  const view = await page();
  try {
    await view.press("Edit by hand");
    const field = (name: string) => view.row().querySelector<HTMLTextAreaElement>(`[name="${name}"]`)!;
    assert.equal(field("body").value, FIRST.body);
    assert.deepEqual(view.chips(), [], "it cannot go while it is changed");
    await act(async () => { type(field("to"), "ada@example.com, bob"); type(field("body"), "Good day."); await delay(0); });
    await view.press("Save");
    assert.match(view.row().querySelector("[role=alert]")!.textContent ?? "", /bob/);
    assert.equal(view.writes.length, 0);
    await view.press("Close");
    assert.match(view.row().textContent ?? "", /I send the plan/, "the letter is as it was");
    await view.press("Edit by hand, there are unsaved changes");
    assert.equal(field("body").value, "Good day.", "and what was typed is kept");
    await act(async () => { type(field("to"), "ada@example.com"); await delay(0); });
    await view.press("Remove the file plan.pdf");
    await view.press("Save");
    assert.deepEqual(view.writes.at(-1)!.body, { input: { attachments: [], to: ["ada@example.com"], body: "Good day." } });
    assert.match(view.row().textContent ?? "", /Good day\./);
    assert.ok(!view.row().querySelector("mark"), "their own words are not news to them");
    await view.press("Bring back the previous version");
    assert.deepEqual(view.writes.at(-1)!.body, { version: 0 });
    assert.match(view.row().textContent ?? "", /I send the plan/);
    await view.press("version 1");
    const list = [...document.querySelectorAll(".agent-letter-versions .standing-sheet-row")].map((one) => one.textContent);
    assert.deepEqual(list, ["Your edit", "First version"]);
  } finally { await view.close(); }
});

test("something else would go than what is seen: nothing goes, and it is said", async () => {
  const view = await page();
  try {
    view.server.refuse = "changed";
    await view.press("Send");
    assert.match(view.row().querySelector(".standing-mishap")!.textContent ?? "", /changed/i);
    assert.deepEqual(view.chips(), ["Send", "Change", "Don't send"]);
  } finally { await view.close(); }
});

test("once it is over it is one short line; what nobody saw the end of is never called sent", async () => {
  for (const [state, words] of [["sent", /Sent at/], ["dropped", /Not sent/], ["leaving", /Unclear whether it was sent/]] as const) {
    const view = await page({ state, done: now - 30_000 });
    try {
      const run = view.task.history![0]!;
      Object.assign(run, { status: "ok", finishedAt: now - 20_000, signal: "update", headline: "Done", waiting: undefined });
      await act(async () => { window.dispatchEvent(new window.Event("focus")); await delay(0); });
      const { refresh } = await import("../widgets/agentsStore.ts").then((store) => ({ refresh: (store as { putAgent(task: ScheduleTaskDto): void }).putAgent }));
      await act(async () => { refresh({ ...view.task, updatedAt: 2 }); await delay(200); });
      assert.equal(view.container.querySelectorAll('.standing-row[data-kind="letter"]').length, 1, state);
      assert.match(view.row().textContent ?? "", words);
      assert.match(view.row().textContent ?? "", /The plan/);
      assert.deepEqual(view.chips(), []);
    } finally { await view.close(); }
  }
});
