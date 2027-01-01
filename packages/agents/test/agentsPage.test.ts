import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import type { ScheduleTaskDto } from "@polyth/session/web-api";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  getComputedStyle: (elt: Element) =>
    (dom as unknown as { getComputedStyle(el: Element): CSSStyleDeclaration }).getComputedStyle(elt),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  },
});
Object.defineProperty(globalThis, "cancelAnimationFrame", {
  configurable: true,
  value: () => {},
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const {
  activateProject,
  applyProjectUpsert,
  beginProjectListRequest,
  getState,
  publishProjectList,
} = await import("../../../apps/web/src/store.ts");
const { default: AgentsPage } = await import("../widgets/AgentsPage.tsx");
const { default: AgentFutureApproval } = await import("../widgets/AgentFutureApproval.tsx");
const { agentsSnapshot } = await import("../widgets/agentsStore.ts");
const { offerAgentSeed } = await import("../widgets/agentSeed.ts");
const { resolveScheduleProjectId } = await import("../widgets/scheduleData.ts");
const { switchCadenceMode } = await import("../widgets/PlannerScheduleFields.tsx");
const { recurrenceSummary } = await import("../widgets/plannerShared.ts");
const { cadenceToView, viewToCadence } = await import("../src/cadenceView.ts");
const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");
const { answerStanding } = await import("./fakeStanding.ts");
const { resetAgentStreams } = await import("../widgets/agentStanding.ts");

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// A failed test leaves its page behind, and the next one would press its buttons.
const left = new Set<() => Promise<void>>();
afterEach(async () => { for (const unmount of [...left]) await unmount(); });

async function mounted(component: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(component);
    await delay(20);
  });
  const unmount = async () => {
    left.delete(unmount);
    await act(async () => { root.unmount(); });
    container.remove();
  };
  left.add(unmount);
  return { container, unmount };
}

/** The agents' page as the host shows it: navigation in and out of it goes
 *  through the host, which here just changes the page's resource. */
function agentsPage(start: string | null = null) {
  const opened: Array<{ resource: string | null; projectId?: string }> = [];
  const sessions: string[] = [];
  let navigate: (resource: string | null) => void = () => {};
  const slots: Array<{ slot: string; context?: Record<string, unknown> }> = [];
  const host = {
    ui: { Slot: (props: { slot: string; context?: Record<string, unknown> }) => { slots.push(props); return null; } },
    navigation: {
      openPage: (_id: string, resource?: string | null, options?: { projectId?: string }) => {
        opened.push({ resource: resource ?? null, ...(options?.projectId ? { projectId: options.projectId } : {}) });
        navigate(resource ?? null);
        return true;
      },
      closePage: () => navigate(null),
    },
    conversation: { openSession: async (id: string) => { sessions.push(id); } },
  } as unknown as WebPackageHost;
  function Harness() {
    const [resource, setResource] = useState<string | null>(start);
    navigate = setResource;
    return createElement(AgentsPage, { host, resource });
  }
  return { element: createElement(Harness), opened, sessions, slots, go: (resource: string | null) => navigate(resource) };
}

const response = (body: unknown, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function resetRegistry(): void {
  resetAgentStreams();
  localStorage.removeItem("polyth.agents.advancedSettings");
  const ticket = beginProjectListRequest();
  publishProjectList(ticket, []);
  activateProject(null);
}

function seedProject(id: string, name: string): void {
  applyProjectUpsert({ id, name, path: `/tmp/${id}`, createdAt: 1 });
}

function taskFor(projectId: string, prompt: string): ScheduleTaskDto {
  return {
    id: `${projectId}-task`,
    projectId,
    prompt,
    kind: "every",
    everyMinutes: 5,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    nextRunAt: Date.now() + 60_000,
    runs: 0,
  };
}

test("resolveScheduleProjectId follows active, override, and recovery rules", () => {
  const projects = [
    { id: "a", name: "Alpha", path: "/a", createdAt: 1 },
    { id: "b", name: "Beta", path: "/b", createdAt: 1 },
  ];
  assert.equal(resolveScheduleProjectId(projects, "a", null), "a");
  assert.equal(resolveScheduleProjectId(projects, null, null), "");
  assert.equal(resolveScheduleProjectId(projects, "a", "b"), "b");
  assert.equal(resolveScheduleProjectId(projects, "a", "missing"), "a");
  assert.equal(resolveScheduleProjectId(projects, null, "missing"), "a");
});

test("a daily time reads as every day, whichever way it was written, and a written cron is never rewritten", () => {
  const written = { kind: "cron" as const, expression: "0 1 * * *", timeZone: "UTC" };
  assert.equal(recurrenceSummary(written), "Every day · 01:00", "not a custom schedule at 1:00");
  assert.equal(recurrenceSummary(written, { includeTime: false }), "Every day");
  assert.equal(recurrenceSummary({ kind: "cron", expression: "30 6 * * 0,1,2,3,4,5,6", timeZone: "UTC" }), "Every day · 06:30");
  assert.deepEqual(viewToCadence(cadenceToView(written)), written, "a no-op save keeps the expression");
  assert.equal(recurrenceSummary({ kind: "cron", expression: "0 9 * * 1", timeZone: "UTC" }), "Every week · Mon · 09:00");
  assert.match(recurrenceSummary({ kind: "cron", expression: "*/5 9-17 * * *", timeZone: "UTC" }), /^Custom schedule/);
});

test("several hours of a day are named, or told by their step when there are many", () => {
  const says = (expression: string) => recurrenceSummary({ kind: "cron", expression, timeZone: "UTC" });
  assert.equal(says("0 * * * *"), "Every hour");
  assert.equal(says("30 * * * *"), "Every hour · :30");
  assert.equal(says("0 8,14,20 * * *"), "Every day · 08:00, 14:00, 20:00");
  assert.equal(says("0 */6 * * *"), "Every day · 00:00, 06:00, 12:00, 18:00");
  assert.equal(says("0 8-22/2 * * *"), "Every day · 08:00–22:00, every 2 h");
  assert.equal(says("15 8,20 * * 1-5"), "Every week · Mon, Tue, Wed, Thu, Fri · 08:15, 20:15");
  for (const other of ["0 9 1,15 * *", "0 9 * 6 *", "0 8-7 * * *", "0 8/0 * * *", "0 9,x * * *"]) assert.match(says(other), /^Custom schedule/, other);
  assert.equal(recurrenceSummary({ kind: "cron", expression: "0 8,20 * * *", timeZone: "UTC" }, { inline: true }), "every day · 08:00, 20:00");
});

test("switching Weekly or Monthly back to Once keeps the chosen clock", () => {
  const weekly = { mode: "weekly" as const, days: [2], hour: 7, minute: 45, timeZone: "UTC" };
  for (const from of [weekly, { mode: "monthly" as const, dayOfMonth: 9, hour: 7, minute: 45, timeZone: "UTC" }]) {
    const once = switchCadenceMode(from, "once");
    assert.equal(once.mode, "once");
    const at = new Date(once.mode === "once" ? once.at : 0);
    assert.deepEqual([at.getHours(), at.getMinutes()], [7, 45]);
    assert.ok(at.getTime() > Date.now(), "the next occurrence is in the future");
  }
});


const buttonNamed = (root: ParentNode, name: string | RegExp): HTMLButtonElement | undefined =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => {
    const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });

/** A row of the settings, opened: "Fine-tuning" first when the row stands in it. */
async function openRow(root: ParentNode, part: string): Promise<HTMLElement> {
  const row = () => root.querySelector<HTMLElement>(`.agent-fold[data-part="${part}"]`);
  if (!row()) await act(async () => { root.querySelector<HTMLButtonElement>(".agent-fine > .agent-fold-title > button")!.click(); await delay(10); });
  const head = row()!.querySelector<HTMLButtonElement>(".agent-fold-head")!;
  if (head.getAttribute("aria-expanded") !== "true") await act(async () => { head.click(); await delay(10); });
  return row()!;
}

/** The page behind an agent's three dots, or a page that opens from it. */
async function openAgentPart(root: ParentNode, name: "Settings" | "Memory"): Promise<void> {
  await act(async () => { root.querySelector<HTMLButtonElement>(".standing-more-sign")!.click(); await delay(30); });
  if (name === "Memory") await act(async () => { root.querySelector<HTMLButtonElement>('[data-leads="memory"]')!.click(); await delay(30); });
}

function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  setter.call(field, value);
  field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
}

/** A fake server: GET list, preview, create, draft. Records every write. */
function fakeServer(initial: ScheduleTaskDto[] = [], draft?: unknown) {
  const tasks = [...initial];
  const writes: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const standing = await answerStanding(tasks, input);
    if (standing) return standing;
    if (url.includes("/api/schedule/preview")) return response({ runs: [Date.now() + 3_600_000], description: "weekly" });
    if (url === "/api/schedule/draft") {
      writes.push({ url, body });
      return draft ? response(draft) : response({ error: "draft-unusable", message: "The model's answer could not be used." }, 502);
    }
    if (url === "/api/schedule" && init?.method === "POST") {
      writes.push({ url, body });
      const triggers = (body.eventTriggers ?? []) as Array<{ id: string; kind: string }>;
      const webhookTokens = Object.fromEntries(triggers.filter((trigger) => trigger.kind === "webhook").map((trigger) => [trigger.id, "tok_" + "x".repeat(40)]));
      const created = { ...taskFor(String(body.projectId), String(body.prompt)), ...body, id: `agent-${tasks.length + 1}`, runs: 0,
        eventTriggers: triggers.map((trigger) => trigger.kind === "webhook" ? { ...trigger, hasToken: true } : trigger) } as ScheduleTaskDto;
      tasks.push(created);
      return response({ ...created, webhookTokens });
    }
    const patched = /^\/api\/schedule\/([^/?]+)$/.exec(url);
    if (patched && init?.method === "PATCH") {
      writes.push({ url, body });
      const index = tasks.findIndex((task) => task.id === patched[1]);
      const before = tasks[index]!;
      const triggers = (body.eventTriggers ?? before.eventTriggers ?? []) as Array<{ id: string; kind: string }>;
      const known = new Set((before.eventTriggers ?? []).map((trigger) => trigger.id));
      const webhookTokens = Object.fromEntries(triggers
        .filter((trigger) => trigger.kind === "webhook" && !known.has(trigger.id))
        .map((trigger) => [trigger.id, "tok_" + "y".repeat(40)]));
      const updated = { ...before, ...body, eventTriggers: triggers.map((trigger) => trigger.kind === "webhook" ? { ...trigger, hasToken: true } : trigger) } as ScheduleTaskDto;
      tasks[index] = updated;
      return response({ ...updated, webhookTokens });
    }
    if (url.endsWith("/context")) {
      if (init?.method === "POST") { writes.push({ url, body }); return response({ ok: true }); }
      return response({
        mode: "rolling", rotateAt: 0.6, whenFull: "new-session",
        session: { id: "ses-1", title: "Agent session", status: "idle", fraction: 0.42, usedTokens: 84_000, limitTokens: 200_000, telemetry: "native" },
        layers: { charter: 320, journal: 180, wake: 40 },
        cache: { telemetry: "measured", ttlMs: 300_000, lastActivityAt: Date.now() - 60_000,
          runs: [{ runId: "r2", at: Date.now() - 60_000, input: 500, read: 8_000, write: 1_500, ratio: 0.8 }] },
        warm: { reason: "wait", ttlMs: 300_000, pings: 3, pingCost: 0.36, coldCost: 1.15, nextPingAt: Date.now() + 180_000, pings24h: 2 },
      });
    }
    if (url === "/api/schedule/script-test") {
      writes.push({ url, body });
      return response({ events: 1, result: { ok: true, decision: { action: "run", note: "Deploy api failed" }, ms: 3 } });
    }
    if (url === "/api/schedule/sources") {
      return response([{ id: "monitoring", label: "Monitoring", types: [{ id: "memory-high", label: "Memory is high" }] }]);
    }
    if (url === "/api/schedule/trigger-preview") {
      writes.push({ url, body });
      return response({ events: 4, wakes: 2, samples: [], recent: [
        { at: Date.now() - 60_000, text: "Session “Deploy staging” failed — exit 1", matched: true },
        { at: Date.now() - 120_000, text: "Session “Docs” completed", matched: false, reason: "outcome" },
        { at: Date.now() - 180_000, text: "Session “Docs” failed", matched: false, reason: "filter", filter: { field: "title", op: "contains", value: "deploy" } },
      ] });
    }
    if (url.includes("/permission")) {
      writes.push({ url, body });
      return response({ ok: true });
    }
    if (url.endsWith("/review")) {
      writes.push({ url, body });
      const index = tasks.findIndex((task) => url.includes(`/${task.id}/`));
      tasks[index] = { ...tasks[index]!, lastReview: { at: Date.now(), sessionId: "one-more", state: "running" } };
      return response(tasks[index]);
    }
    if (url === "/api/schedule" || url.startsWith("/api/schedule?")) return response({ tasks, loopErrors: [] });
    throw new Error(`Unexpected request: ${url}`);
  };
  return { writes, tasks };
}

test("the agents' page asks for a project when the registry is empty", async () => {
  resetRegistry();
  fakeServer();
  const page = agentsPage();
  const view = await mounted(page.element);
  assert.match(view.container.textContent ?? "", /No projects yet/i);
  assert.equal(view.container.querySelector(".agents-home-row"), null);
  await view.unmount();
});

test("the agents' home lists every agent by project with its last word; templates wait in the empty state", async () => {
  resetRegistry();
  seedProject("ag-a", "Alpha");
  seedProject("ag-b", "Beta");
  fakeServer([{ ...taskFor("ag-b", "Watch the build."), title: "Build watcher", description: "Keeps CI green." }]);
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  const sections = [...view.container.querySelectorAll(".agents-section")];
  assert.deepEqual(sections.map((section) => section.querySelector(".agents-section-title")!.textContent), ["Beta"],
    "agents are grouped under their project; a project without agents stays out");
  const row = sections[0]!.querySelector(".agents-home-row")!;
  assert.match(row.querySelector(".agents-home-name")!.textContent ?? "", /Build watcher/);
  assert.match(row.querySelector(".agents-home-line")!.textContent ?? "", /Keeps CI green\./, "its purpose until it reports");
  assert.match(row.querySelector(".agents-home-state")!.textContent ?? "", /Next check (today|tomorrow) at/i);
  assert.doesNotMatch(view.container.textContent ?? "", /Nightly release captain/, "templates do not crowd a home that has agents");
  await view.unmount();

  fakeServer();
  const empty = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  assert.match(empty.container.textContent ?? "", /Agents keep working while you don't/);
  assert.ok(buttonNamed(empty.container, /Nightly release captain/), "the empty home offers the templates");
  await empty.unmount();
});

test("a template becomes an active agent in two interactions, and its page opens", async () => {
  resetRegistry();
  seedProject("ag-tpl", "Templates");
  activateProject("ag-tpl");
  const server = fakeServer();
  const page = agentsPage();
  const view = await mounted(page.element);
  await act(async () => { await delay(30); });

  await act(async () => { buttonNamed(view.container, /Nightly release captain/)!.click(); await delay(20); });
  assert.equal(page.opened.at(-1)?.resource, "new", "a new agent opens on its own page");
  const name = (await openRow(view.container, "look")).querySelector<HTMLInputElement>("input");
  assert.equal(name?.value, "Nightly release captain", "the template fills the form");
  assert.equal(view.container.querySelector(".agents-bar-title")?.textContent, "Nightly release captain", "the page is titled by the draft");
  assert.equal(document.activeElement?.tagName === "INPUT" || document.activeElement?.tagName === "TEXTAREA", false,
    "no field takes focus on open");
  assert.match(view.container.querySelector('[data-part="when"] .agent-fold-value')?.textContent ?? "", /02:30|2:30/, "a folded row says what it is set to");

  await act(async () => { buttonNamed(view.container, "Activate")!.click(); await delay(30); });
  const created = server.writes.find((write) => write.url === "/api/schedule")!;
  assert.equal(created.body.title, "Nightly release captain");
  assert.equal(created.body.enabled, true);
  assert.equal(created.body.projectId, "ag-tpl");
  assert.deepEqual(created.body.target, { mode: "dedicated-session" }, "templates default to the rolling context");
  assert.equal(created.body.pauseAfterFailures, 2, "the template's own run settings apply");
  assert.match(String(created.body.prompt), /unmerged/i);
  assert.deepEqual(page.opened.at(-1), { resource: "agent-1", projectId: "ag-tpl" }, "the new agent's page opens");
  await act(async () => { await delay(20); });
  assert.equal(view.container.querySelector(".standing-name")?.textContent, "Nightly release captain");
  assert.ok(view.container.querySelector(".standing"), "on its conversation");
  await view.unmount();
});

test("the nightly release captain template is nightly, activatable, and charters unmerged review with subagents", async () => {
  resetRegistry();
  seedProject("ag-cap", "Captain");
  activateProject("ag-cap");
  const server = fakeServer();
  const page = agentsPage();
  const view = await mounted(page.element);
  await act(async () => { await delay(30); });

  await act(async () => { buttonNamed(view.container, /Nightly release captain/)!.click(); await delay(20); });
  const name = (await openRow(view.container, "look")).querySelector<HTMLInputElement>("input");
  assert.equal(name?.value, "Nightly release captain", "the template fills the form");
  assert.equal(buttonNamed(view.container, "Activate")?.disabled, false,
    "the template draft is activatable without editing anything");

  await act(async () => { buttonNamed(view.container, "Activate")!.click(); await delay(30); });
  const created = server.writes.find((write) => write.url === "/api/schedule")!;
  assert.equal(created.body.title, "Nightly release captain");
  assert.equal(created.body.enabled, true);
  assert.deepEqual(created.body.target, { mode: "dedicated-session" }, "it keeps one rolling nightly conversation");
  assert.equal(created.body.manualOnly, false, "it wakes on a schedule, not only by hand");
  const cadence = created.body.cadence as { kind: string; expression: string; timeZone: string };
  assert.equal(cadence.kind, "cron");
  assert.equal(cadence.expression, "30 2 * * 0,1,2,3,4,5,6",
    "it runs every night, because the nightly channel builds every day");
  assert.equal(created.body.catchUp, "once", "a night missed while the host was down still runs before the build");
  assert.equal(created.body.overlapPolicy, "skip");
  assert.deepEqual(created.body.budget, { runsPerDay: 2 }, "the nightly run plus one manual retry");
  assert.equal(created.body.pauseAfterFailures, 2);
  assert.deepEqual(created.body.approvals, { timeoutMinutes: 20, onTimeout: "reject" },
    "an unanswered request at night is declined so the run still reports by morning");
  assert.equal(created.body.notify, "updates", "every nightly report reaches the person");
  const charter = String(created.body.prompt);
  assert.match(charter, /unmerged/i, "the charter reviews unmerged work, not only merged pull requests");
  assert.match(charter, /agent\.spawn/, "the charter delegates through Polyth subagents");
  assert.match(charter, /git push origin master/, "the charter pushes verified master for the nightly release");
  assert.match(charter, /nightly (build|release)/i, "the charter prepares the nightly build and release");
  await view.unmount();
});

test("the nightly bug triage template is nightly, triages private reports and keeps reporters out of public", async () => {
  resetRegistry();
  seedProject("ag-bug", "Bugs");
  activateProject("ag-bug");
  const server = fakeServer();
  const page = agentsPage();
  const view = await mounted(page.element);
  await act(async () => { await delay(30); });

  assert.ok(buttonNamed(view.container, /Nightly bug triage/), "the empty home offers the template next to the captain");
  await act(async () => { buttonNamed(view.container, /Nightly bug triage/)!.click(); await delay(20); });
  const name = (await openRow(view.container, "look")).querySelector<HTMLInputElement>("input");
  assert.equal(name?.value, "Nightly bug triage", "the template fills the form");
  assert.equal(buttonNamed(view.container, "Activate")?.disabled, false,
    "the template draft is activatable without editing anything");

  await act(async () => { buttonNamed(view.container, "Activate")!.click(); await delay(30); });
  const created = server.writes.find((write) => write.url === "/api/schedule")!;
  assert.equal(created.body.title, "Nightly bug triage");
  assert.equal(created.body.enabled, true);
  assert.deepEqual(created.body.target, { mode: "dedicated-session" }, "it keeps one rolling triage conversation");
  assert.equal(created.body.manualOnly, false, "it wakes on a schedule, not only by hand");
  const cadence = created.body.cadence as { kind: string; expression: string; timeZone: string };
  assert.equal(cadence.kind, "cron");
  assert.equal(cadence.expression, "45 1 * * 0,1,2,3,4,5,6",
    "it runs an hour before the night's release captain, every night");
  assert.equal(created.body.catchUp, "once", "a night missed while the host was down still runs");
  assert.equal(created.body.overlapPolicy, "skip");
  assert.deepEqual(created.body.budget, { runsPerDay: 2 }, "the nightly triage plus one manual retry");
  assert.equal(created.body.pauseAfterFailures, 2);
  assert.deepEqual(created.body.approvals, { timeoutMinutes: 20, onTimeout: "reject" },
    "an unanswered request at night is declined so the run still reports by morning");
  assert.equal(created.body.notify, "updates", "every nightly triage report reaches the person");
  const charter = String(created.body.prompt);
  assert.match(charter, /Polyth\/nightly-reports/, "the charter names the private reports repository");
  assert.match(charter, /Duplicate of #N/, "it merges duplicates instead of filing one issue per report");
  assert.match(charter, /<!-- polyth-release: channel=nightly source=<sha> -->/,
    "it resolves a report's version to its source commit");
  assert.match(charter, /session\.create with standalone=true/,
    "a bounded fix goes to a visible chat the person can watch and steer");
  assert.match(charter, /never a subagent/, "a fix is never hidden as the agent's sub-session");
  assert.match(charter, /Never use agent\.spawn for this work/);
  assert.match(charter, /merges it from that chat's isolation card/, "the person, not the agent, merges a fix");
  assert.match(charter, /never @mention a reporter/i, "privacy is absolute: no reporter is mentioned publicly");
  await view.unmount();
});

test("drafting from a description pre-fills the form, and missing fields explain why Activate is off", async () => {
  resetRegistry();
  seedProject("ag-draft", "Drafts");
  activateProject("ag-draft");
  const server = fakeServer([], {
    name: "Morning digest",
    description: "Summarises the repo.",
    charter: "You summarise what changed overnight and report risks.",
    icon: "docs",
    schedule: { kind: "cron", expression: "30 8 * * 1-5", timeZone: "UTC" },
    context: "rolling",
  });
  const view = await mounted(agentsPage("new").element);
  await act(async () => { await delay(30); });

  const describe = view.container.querySelector<HTMLTextAreaElement>(".agents-start textarea")!;
  assert.notEqual(document.activeElement, describe, "the description field does not grab focus");
  const draftButton = buttonNamed(view.container, "Draft the agent")!;
  assert.equal(draftButton.disabled, true, "nothing to draft from yet");
  await act(async () => { typeInto(describe, "Every morning summarise the repo"); await delay(0); });
  await act(async () => { buttonNamed(view.container, "Draft the agent")!.click(); await delay(30); });

  const request = server.writes.find((write) => write.url === "/api/schedule/draft")!;
  assert.equal(request.body.projectId, "ag-draft");
  assert.equal(request.body.description, "Every morning summarise the repo");
  assert.match(view.container.textContent ?? "", /Drafted from your description/);
  const name = (await openRow(view.container, "look")).querySelector<HTMLInputElement>("input")!;
  assert.equal(name.value, "Morning digest");

  await act(async () => { typeInto(name, ""); await delay(0); });
  assert.equal(buttonNamed(view.container, "Activate")!.disabled, true);
  assert.match(view.container.querySelector(".agent-footer")?.textContent ?? "", /Give the agent a name/);
  assert.equal(server.writes.filter((write) => write.url === "/api/schedule").length, 0, "nothing was saved");
  await view.unmount();
});

test("an unusable draft says so and offers to fill the agent in by hand", async () => {
  resetRegistry();
  seedProject("ag-fail", "Fails");
  activateProject("ag-fail");
  fakeServer();
  const view = await mounted(agentsPage("new").element);
  await act(async () => { await delay(30); });
  await act(async () => { typeInto(view.container.querySelector(".agents-start textarea")!, "Watch the deploys"); await delay(0); });
  await act(async () => { buttonNamed(view.container, "Draft the agent")!.click(); await delay(30); });
  assert.match(view.container.textContent ?? "", /could not be used/);
  await act(async () => { buttonNamed(view.container, "Fill in by hand")!.click(); await delay(10); });
  const charter = (await openRow(view.container, "charter")).querySelector<HTMLTextAreaElement>("textarea")!;
  assert.equal(charter.value, "Watch the deploys", "the description becomes the starting instructions");
  await view.unmount();
});

test("Make agent from a chat opens the start page for that conversation and drafts from it", async () => {
  resetRegistry();
  seedProject("ag-chat", "Chats");
  const server = fakeServer();
  const page = agentsPage();
  const view = await mounted(page.element);
  await act(async () => { await delay(30); });
  await act(async () => {
    offerAgentSeed({ projectId: "ag-chat", sessionId: "ses-1", sessionTitle: "Fix flaky tests" });
    await delay(10);
  });
  assert.deepEqual(page.opened.at(-1), { resource: "new", projectId: "ag-chat" }, "the start page opens in the chat's project");
  assert.match(view.container.textContent ?? "", /From the conversation “Fix flaky tests”/);
  const draftButton = buttonNamed(view.container, "Draft the agent")!;
  assert.equal(draftButton.disabled, false, "the conversation alone is enough to draft from");
  await act(async () => { draftButton.click(); await delay(30); });
  const request = server.writes.find((write) => write.url === "/api/schedule/draft")!;
  assert.equal(request.body.sessionId, "ses-1");
  assert.equal(request.body.projectId, "ag-chat");
  await view.unmount();
});

test("a new agent checks lightly, and its checks may run on a model of their own", async () => {
  resetRegistry();
  seedProject("ag-light", "Light");
  activateProject("ag-light");
  const server = fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Nightly release captain/)!.click(); await delay(20); });
  await openRow(view.container, "file");
  await act(async () => { buttonNamed(view.container, "Edit as a file")!.click(); await delay(10); });
  const text = view.container.querySelector<HTMLTextAreaElement>(".agent-file textarea")!;
  await act(async () => { typeInto(text, text.value.replace(/\n---\n/, '\nbeatModel: {"model":"openai/gpt-5-mini","harness":"codex"}\n---\n')); await delay(10); });
  assert.equal(view.container.querySelector(".agent-file-error"), null);
  await act(async () => { buttonNamed(view.container, "Edit as a form")!.click(); await delay(20); });

  const wakes = await openRow(view.container, "wakes");
  const line = (label: string) => [...wakes.querySelectorAll(".agent-line")].find((row) => row.querySelector(".agent-line-label")?.textContent === label);
  assert.match(line("Light check")!.textContent ?? "", /short conversation of its own/);
  assert.match(line("Model for checks")!.textContent ?? "", /gpt-5-mini/);
  const light = line("Light check")!.querySelector<HTMLElement>('[role="switch"], input')!;
  await act(async () => { light.click(); await delay(10); });
  assert.equal(line("Model for checks"), undefined, "only light checks have a model of their own");
  await act(async () => { light.click(); await delay(10); });

  await act(async () => { buttonNamed(view.container, "Activate")!.click(); await delay(30); });
  const created = server.writes.find((write) => write.url === "/api/schedule")!;
  assert.equal((created.body.heartbeat as { light?: boolean }).light, true);
  assert.deepEqual(created.body.beatModel, { providerID: "openai", modelID: "gpt-5-mini", harnessId: "codex" });
  await view.unmount();
});

test("the day of month can be cleared while typing in the wake section", async () => {
  resetRegistry();
  seedProject("ag-month", "Monthly");
  activateProject("ag-month");
  fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Dependency watch/)!.click(); await delay(20); });
  const wakes = await openRow(view.container, "when");
  const monthly = [...wakes.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent === "Monthly");
  await act(async () => { monthly?.click(); await delay(0); });
  const day = wakes.querySelector<HTMLInputElement>("input.planner-day-input")!;
  await act(async () => { typeInto(day, ""); await delay(0); });
  assert.equal(day.value, "", "a cleared field stays empty instead of snapping to 1");
  await act(async () => { typeInto(day, "5"); await delay(0); });
  assert.equal(day.value, "5");
  await view.unmount();
});

test("an event wake is added from the menu, previews the last day and is saved with the agent", async () => {
  resetRegistry();
  seedProject("ag-ev", "Events");
  activateProject("ag-ev");
  const server = fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Troubleshooter/)!.click(); await delay(20); });

  const wakes = await openRow(view.container, "wakes");
  await act(async () => { buttonNamed(wakes, "Add a wake")!.click(); await delay(20); });
  const failed = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => /session in this project fails/.test(item.textContent ?? ""));
  assert.ok(failed, "the menu offers a session-failed wake");
  await act(async () => { failed!.click(); await delay(500); });

  const row = wakes.querySelector(".agent-event-wake")!;
  assert.match(row.textContent ?? "", /When a session in this project fails/);
  assert.match(row.querySelector('[role="status"]')?.textContent ?? "", /would have woken it 2 times \(4 events\)/);
  const preview = server.writes.find((write) => write.url === "/api/schedule/trigger-preview")!;
  assert.equal((preview.body.trigger as { kind: string }).kind, "session");

  await act(async () => { buttonNamed(view.container, "Activate")!.click(); await delay(30); });
  const created = server.writes.find((write) => write.url === "/api/schedule")!;
  assert.deepEqual(created.body.eventTriggers, [{
    id: "session-fails", kind: "session", on: ["failed"], pace: { quietMs: 60_000, coalesce: "latest", maxPerHour: 6 },
  }]);
  assert.equal(created.body.manualOnly, true, "the troubleshooter keeps waking only by hand and on events");
  await view.unmount();
});

test("a request waiting in an agent's run is answered in the talk, and from the home", async () => {
  resetRegistry();
  seedProject("ag-inbox", "Inbox");
  activateProject("ag-inbox");
  const waiting = {
    ...taskFor("ag-inbox", "Clean the build cache."),
    id: "agent-inbox", title: "Cache cleaner", runs: 1,
    history: [{
      runId: "r1", startedAt: Date.now() - 60_000, status: "running" as const, sessionId: "ses-9",
      waiting: [{ requestId: "req-1", kind: "permission" as const, title: "bash · rm -rf .cache", since: Date.now() - 30_000 }],
    }],
  };
  const server = fakeServer([waiting]);
  const page = agentsPage("agent-inbox");
  const view = await mounted(page.element);
  await act(async () => { await delay(30); });
  // The decision itself is the chat's card, which the host mounts in this slot.
  const asked = page.slots.filter((entry) => entry.slot === "session.permission.requests");
  assert.ok(asked.length > 0, "the conversation asks the host for the session's permission card");
  assert.deepEqual(asked.at(-1)!.context, { sessionId: "ses-9", requestIds: ["req-1"] });
  const wait = view.container.querySelector('.standing-row[data-kind="request"]')!;
  assert.ok(wait.querySelector(".standing-card"), "it stands where the run asked");
  assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /^Waiting for you$/);
  await act(async () => { buttonNamed(wait, "Open session")!.click(); await delay(10); });
  assert.deepEqual(page.sessions, ["ses-9"], "the way into the session stays beside the card");
  await view.unmount();

  const home = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  const inbox = home.container.querySelector(".agents-home-request")!;
  assert.match(inbox.textContent ?? "", /Cache cleaner/);
  assert.match(inbox.textContent ?? "", /bash · rm -rf \.cache/);
  await act(async () => { buttonNamed(inbox, "Deny")!.click(); await delay(30); });
  assert.match(JSON.stringify(server.writes.at(-1)!.body), /reject/);
  // The list still names it until the run's observer notices the answer.
  assert.ok(!home.container.querySelector(".agents-home-request"), "answered, it leaves at the click");
  await home.unmount();
});

test("an inbox answer the server refuses comes back and says so", async () => {
  resetRegistry();
  seedProject("ag-refused", "Refused");
  activateProject("ag-refused");
  fakeServer([{
    ...taskFor("ag-refused", "Clean the build cache."),
    id: "agent-refused", title: "Cache cleaner", runs: 1,
    history: [{
      runId: "r1", startedAt: Date.now() - 60_000, status: "running" as const, sessionId: "ses-7",
      waiting: [{ requestId: "req-7", kind: "permission" as const, title: "bash · rm -rf .cache", since: Date.now() - 30_000 }],
    }],
  }]);
  const listed = globalThis.fetch;
  globalThis.fetch = async (input, init) => String(input).includes("/permission")
    ? response({ error: "permission request already resolved", code: "conflict" }, 409)
    : listed(input, init);
  const home = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  const inbox = home.container.querySelector(".agents-home-request")!;
  await act(async () => { buttonNamed(inbox, "Allow once")!.click(); await delay(30); });
  assert.ok(home.container.querySelector(".agents-home-request"), "offered again");
  assert.match(getState().uiError ?? "", /already resolved/i);
  await home.unmount();
});

test("the checkbox on an agent's card raises the agent's own level, and only when it may", async () => {
  resetRegistry();
  seedProject("ag-next", "Next");
  activateProject("ag-next");
  const agent = (id: string, extra: Partial<ScheduleTaskDto> = {}) => ({
    ...taskFor("ag-next", "Build."), id, title: id, runs: 1, ownerUserId: "usr-1",
    target: { mode: "dedicated-session" as const },
    history: [{ runId: "r1", startedAt: 1, status: "running" as const, sessionId: `ses-${id}` }],
    ...extra,
  });
  const server = fakeServer([
    agent("own"),
    agent("nobody", { ownerUserId: undefined }),
    agent("file", { source: "loop-file" as const }),
    agent("routine", { permissions: "routine" as const }),
    agent("refused"),
  ] as ScheduleTaskDto[]);
  const listed = globalThis.fetch;
  globalThis.fetch = async (input, init) => init?.method === "PATCH" && String(input).endsWith("/refused")
    ? response({ error: "forbidden", code: "forbidden" }, 403)
    : listed(input, init);
  const list = await mounted(agentsPage("own").element);
  await act(async () => { await delay(30); });
  await list.unmount();

  const host = { sessions: { subscribe: () => () => {}, get: () => ({ purpose: "agent" }) } } as unknown as WebPackageHost;
  const open = async (sessionId: string, level: "routine" | "all") => {
    const effects: Array<{ confirmNote?: string; apply(level: "routine" | "all"): void }> = [];
    const view = await mounted(createElement(AgentFutureApproval, {
      host, sessionId, level,
      addPolicyEffect: (effect) => { effects.push(effect); return () => { effects.splice(effects.indexOf(effect), 1); }; },
    }));
    await act(async () => { await delay(20); });
    return { view, effects, box: view.container.querySelector<HTMLInputElement>('.agent-future-approval input[type="checkbox"]') };
  };
  for (const [sessionId, level] of [["ses-nobody", "routine"], ["ses-file", "routine"], ["ses-routine", "routine"], ["ses-stranger", "routine"]] as const) {
    const { view, box } = await open(sessionId, level);
    assert.ok(!box, `${sessionId}: not offered`);
    await view.unmount();
  }
  const raise = await open("ses-routine", "all");
  assert.ok(raise.box, "an agent on Auto-Approve can still be raised to Full access");
  await raise.view.unmount();

  const { view, effects, box } = await open("ses-own", "routine");
  assert.ok(box, "offered on the agent's own session");
  assert.equal(effects.length, 0, "unticked, the decision stays with this session");
  await act(async () => { box.click(); await delay(10); });
  assert.equal(effects.length, 1);
  assert.ok(effects[0]!.confirmNote, "Full access's confirmation names it");
  await act(async () => { box.click(); await delay(10); });
  assert.equal(effects.length, 0, "unticking takes it back");
  await act(async () => { box.click(); await delay(10); });
  await act(async () => { effects[0]!.apply("routine"); await delay(30); });
  assert.deepEqual(server.writes.filter((write) => write.url === "/api/schedule/own").map((write) => write.body), [{ permissions: "routine" }]);
  assert.equal(agentsSnapshot().agents?.find((item) => item.id === "own")?.permissions, "routine", "what its settings read");
  assert.match(getState().uiError ?? "", /Next sessions of own/);
  await view.unmount();

  const refused = await open("ses-refused", "routine");
  await act(async () => { refused.box!.click(); await delay(10); });
  await act(async () => { refused.effects[0]!.apply("routine"); await delay(30); });
  assert.equal(agentsSnapshot().agents?.find((item) => item.id === "refused")?.permissions, undefined, "restored");
  assert.match(getState().uiError ?? "", /was not saved/);
  await refused.view.unmount();
});

test("an agent's settings say where the level applies", async () => {
  resetRegistry();
  seedProject("ag-level", "Level");
  activateProject("ag-level");
  fakeServer([{ ...taskFor("ag-level", "Build."), id: "agent-level", title: "Builder", permissions: "routine" } as ScheduleTaskDto]);
  const view = await mounted(agentsPage("agent-level").element);
  await act(async () => { await delay(30); });
  await openAgentPart(view.container, "Settings");
  const allowed = await openRow(view.container, "allowed");
  assert.match(allowed.textContent ?? "", /Applies to every new session of this agent/);
  assert.match(allowed.textContent ?? "", /Auto-approve/);
  assert.equal(allowed.querySelector<HTMLInputElement>("input:checked")!.value, "routine");
  await view.unmount();
});

test("a question waits in the talk and is answered in its session", async () => {
  resetRegistry();
  seedProject("ag-ask", "Ask");
  activateProject("ag-ask");
  fakeServer([{
    ...taskFor("ag-ask", "Ask things."),
    id: "agent-ask", title: "Asker", runs: 1,
    history: [{
      runId: "r1", startedAt: Date.now() - 60_000, status: "running" as const, sessionId: "ses-5",
      waiting: [{ requestId: "q-1", kind: "question" as const, title: "Which branch?", since: Date.now() - 30_000 }],
    }],
  }]);
  const page = agentsPage("agent-ask");
  const view = await mounted(page.element);
  await act(async () => { await delay(30); });
  const asked = view.container.querySelector('.standing-row[data-kind="request"]')!;
  assert.match(asked.querySelector(".standing-balloon")!.textContent ?? "", /Which branch\?/);
  await act(async () => { buttonNamed(asked, "Answer in the session")?.click(); await delay(10); });
  assert.deepEqual(page.sessions, ["ses-5"], "without its answers here the way leads into the session");
  assert.equal(page.slots.some((entry) => entry.slot === "session.permission.requests"), false, "no permission card for a question");
  await view.unmount();
});

test("a credential form stands in the talk where the run asked for it", async (t) => {
  resetRegistry();
  seedProject("ag-key", "Key");
  activateProject("ag-key");
  fakeServer([{
    ...taskFor("ag-key", "Release nightly."),
    id: "agent-key", title: "Releaser", runs: 1,
    history: [{
      runId: "r1", startedAt: Date.now() - 60_000, status: "running" as const, sessionId: "ses-key",
      waiting: [{ requestId: "k-1", kind: "secret" as const, title: "Nightly token", since: Date.now() - 30_000 }],
    }],
  }]);
  const page = agentsPage("agent-key");
  const view = await mounted(page.element);
  t.after(() => view.unmount());
  await act(async () => { await delay(30); });
  const row = view.container.querySelector('.standing-row[data-kind="request"]')!;
  assert.ok(row.querySelector(".standing-card"), "it stands where the run asked");
  const asked = page.slots.filter((entry) => entry.slot === "session.secret.requests");
  assert.ok(asked.length > 0, "the host mounts the vault's own form");
  assert.deepEqual(asked.at(-1)!.context, { sessionId: "ses-key", requestIds: ["k-1"] });
  assert.equal(page.slots.some((entry) => entry.slot === "session.permission.requests"), false, "a form is not a permission");
  assert.match(view.container.querySelector(".standing-status")!.textContent ?? "", /^Waiting for you$/);
  await act(async () => { buttonNamed(row, "Open session")!.click(); await delay(10); });
  assert.deepEqual(page.sessions, ["ses-key"]);
});

test("pausing an agent shows Paused at once and restores it when the server refuses", async () => {
  resetRegistry();
  seedProject("ag-pause", "Pause");
  activateProject("ag-pause");
  fakeServer([{ ...taskFor("ag-pause", "Watch the queue."), id: "agent-pause", title: "Queue watcher", runs: 1, lastRunAt: Date.now() - 60_000 }]);
  const listed = globalThis.fetch;
  let refuse!: () => void;
  const pauses: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/pause")) {
      pauses.push(url);
      return new Promise<Response>((resolve) => { refuse = () => resolve(response({ error: "Scheduler is busy" }, 409)); });
    }
    return listed(input, init);
  }) as typeof fetch;
  const view = await mounted(agentsPage("agent-pause").element);
  const phase = () => view.container.querySelector(".agent-screen")?.getAttribute("data-phase");
  await act(async () => { await delay(30); });
  assert.equal(phase(), "idle");
  await act(async () => { view.container.querySelector<HTMLButtonElement>(".standing-more-sign")!.click(); await delay(10); });
  const pause = buttonNamed(view.container, "Pause")!;
  await act(async () => { pause.click(); await delay(20); });
  assert.equal(phase(), "paused", "paused before the server answers");
  assert.ok(buttonNamed(view.container, "Resume"), "the same place offers to resume");
  await act(async () => { refuse(); await delay(30); });
  assert.equal(pauses.length, 1, "sent once");
  assert.equal(phase(), "idle", "restored after the refusal");
  assert.match(getState().uiError ?? "", /Scheduler is busy/);
  await view.unmount();
});

test("a webhook wake shows its URL once after saving, and integration sources are offered", async () => {
  resetRegistry();
  seedProject("ag-hook", "Hooks");
  activateProject("ag-hook");
  fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Troubleshooter/)!.click(); await delay(20); });
  const wakes = () => view.container.querySelector('[data-part="wakes"]')!;
  await openRow(view.container, "wakes");
  await act(async () => { buttonNamed(wakes(), "Add a wake")!.click(); await delay(20); });
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  assert.ok(items.some((item) => /When Monitoring reports/.test(item.textContent ?? "")), "registered sources are offered");
  await act(async () => { items.find((item) => /webhook is called/.test(item.textContent ?? ""))!.click(); await delay(20); });
  assert.match(wakes().textContent ?? "", /The URL appears once you save the agent\./);

  await act(async () => { buttonNamed(view.container, "Activate")!.click(); await delay(40); });
  // The new agent's page opens on Settings so the one-time URL is in view.
  assert.equal(view.container.querySelector(".standing-more-sign")?.getAttribute("aria-expanded"), "true", "the page opens on Settings");
  assert.ok(view.container.querySelector('[data-part="wakes"] .agent-hook'), "the one-time URL is on the page");
  const hook = view.container.querySelector(".agent-hook")!;
  assert.match(hook.querySelector("code")!.textContent ?? "", /\/hooks\/schedule\/tok_x{40}$/);
  assert.match(hook.textContent ?? "", /shown only once/);
  await view.unmount();
});

test("Memory shows the notebook and context and cost: occupancy, layers, cache share and the keep-warm decision", async () => {
  resetRegistry();
  seedProject("ag-ctx", "Context");
  activateProject("ag-ctx");
  const server = fakeServer([{ ...taskFor("ag-ctx", "You keep CI green."), id: "agent-ctx", title: "CI keeper", target: { mode: "dedicated-session" } }]);
  const view = await mounted(agentsPage("agent-ctx").element);
  await act(async () => { await delay(30); });
  await openAgentPart(view.container, "Memory");
  await act(async () => { await delay(10); });
  assert.match(view.container.querySelector(".agent-memory-context .agents-section-title")?.textContent ?? "", /Context and cost/);
  const panel = view.container.querySelector(".agent-context")!;
  const text = panel.textContent ?? "";
  assert.match(text, /42% of the context used · 84,000 \/ 200,000 · new session at 60%/);
  assert.match(text, /Instructions ≈320/);
  assert.match(text, /80% from cache on average/);
  assert.match(text, /about 5 min after use · probably still warm now/);
  assert.match(text, /3 keep-alives \(≈0\.36× the instructions' input price\) cost less than a cold start \(≈1\.15×\)/);
  assert.match(text, /2 keep-alives in 24 h/);
  await act(async () => { buttonNamed(panel, "Start a new session next run")!.click(); await delay(30); });
  const action = server.writes.find((write) => write.url.endsWith("/context"))!;
  assert.deepEqual(action.body, { action: "new-session" });
  assert.match(panel.textContent ?? "", /The next run starts a new session\./);
  await view.unmount();
});

test("Edit as a file mirrors the form both ways and blocks saving while the file is invalid", async () => {
  resetRegistry();
  seedProject("ag-file", "Files");
  activateProject("ag-file");
  fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Nightly release captain/)!.click(); await delay(20); });
  await openRow(view.container, "file");
  await act(async () => { buttonNamed(view.container, "Edit as a file")!.click(); await delay(10); });
  const text = view.container.querySelector<HTMLTextAreaElement>(".agent-file textarea")!;
  assert.match(text.value, /^---\nformat: agent\/v1\nid: nightly-release-captain\nname: Nightly release captain\n/);
  assert.match(text.value, /context: rolling/);
  assert.ok(buttonNamed(view.container, "Edit as a form"), "the way back to the form");

  await act(async () => { typeInto(text, text.value.replace("name: Nightly release captain", "name: Night shift")); await delay(10); });
  assert.equal(view.container.querySelector(".agent-file-error"), null);
  assert.equal(view.container.querySelector(".agents-bar-title")!.textContent, "Night shift", "the form follows the file");

  await act(async () => { typeInto(text, text.value.replace(/\nheartbeat: .*/, "").replace("context: rolling", "context: sideways")); await delay(10); });
  assert.match(view.container.querySelector(".agent-file-error")!.textContent ?? "", /context must be one of fresh, rolling/);
  assert.equal(buttonNamed(view.container, "Activate")!.disabled, true);
  assert.match(view.container.querySelector(".agent-footer")!.textContent ?? "", /Fix the agent file first/);
  await view.unmount();
});

test("the dry run lists the latest events and why each would or would not wake the agent", async () => {
  resetRegistry();
  seedProject("ag-dry", "Dry");
  activateProject("ag-dry");
  fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Troubleshooter/)!.click(); await delay(20); });
  const wakes = await openRow(view.container, "wakes");
  await act(async () => { buttonNamed(wakes, "Add a wake")!.click(); await delay(20); });
  const failed = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => /session in this project fails/.test(item.textContent ?? ""))!;
  await act(async () => { failed.click(); await delay(500); });
  const dry = wakes.querySelector(".agent-dry-run-events")!;
  const lines = [...dry.querySelectorAll("li")].map((li) => li.textContent ?? "");
  assert.match(lines[0]!, /Deploy staging.*would wake the agent/);
  assert.match(lines[1]!, /a different outcome/);
  assert.match(lines[2]!, /filtered out: Session title contains “deploy”/);
  await view.unmount();
});

test("a wake script is written, tested on recent events and saved with the wake", async () => {
  resetRegistry();
  seedProject("ag-script", "Scripts");
  activateProject("ag-script");
  const server = fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Troubleshooter/)!.click(); await delay(20); });
  const wakes = await openRow(view.container, "wakes");
  await act(async () => { buttonNamed(wakes, "Add a wake")!.click(); await delay(20); });
  const failed = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => /session in this project fails/.test(item.textContent ?? ""))!;
  await act(async () => { failed.click(); await delay(20); });
  await act(async () => { wakes.querySelector<HTMLButtonElement>(".agent-script-toggle")!.click(); await delay(10); });
  const editor = wakes.querySelector<HTMLTextAreaElement>(".agent-script textarea")!;
  assert.match(editor.placeholder, /return \{ action: "run"/, "the placeholder shows a working example");
  await act(async () => { typeInto(editor, 'return { action: "run", note: events[0].fields.title };'); await delay(10); });
  await act(async () => { buttonNamed(wakes, "Test on recent events")!.click(); await delay(30); });
  assert.match(wakes.querySelector(".agent-script-outcome")!.textContent ?? "", /Would wake the agent \(events: 1, 3 ms\) — Deploy api failed/);
  const tested = server.writes.find((write) => write.url === "/api/schedule/script-test")!;
  assert.equal((tested.body.trigger as { script: string }).script, 'return { action: "run", note: events[0].fields.title };');

  await act(async () => { buttonNamed(view.container, "Activate")!.click(); await delay(30); });
  const created = server.writes.find((write) => write.url === "/api/schedule")!;
  assert.equal((created.body.eventTriggers as Array<{ script?: string }>)[0]!.script, 'return { action: "run", note: events[0].fields.title };');
  await view.unmount();
});

test("backup models are added, ordered and saved; Full access is chosen with a warning", async () => {
  resetRegistry();
  seedProject("ag-backup", "Backups");
  activateProject("ag-backup");
  const server = fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Troubleshooter/)!.click(); await delay(20); });

  const identity = () => view.container.querySelector('[data-part="model"]')!;
  await openRow(view.container, "model");
  await act(async () => { buttonNamed(identity(), "Add backup model")!.click(); await delay(20); });
  assert.equal(identity().querySelectorAll(".agent-backup").length, 1);
  assert.equal(buttonNamed(view.container, "Activate")!.disabled, true, "an empty backup blocks saving");
  assert.match(view.container.querySelector(".agent-footer")!.textContent ?? "", /Choose a model for every backup/);
  await act(async () => { buttonNamed(identity(), "Remove: Backup 1")!.click(); await delay(10); });
  assert.equal(identity().querySelectorAll(".agent-backup").length, 0);

  // Two complete backups through the file view, then reordered in the form.
  await openRow(view.container, "file");
  await act(async () => { buttonNamed(view.container, "Edit as a file")!.click(); await delay(10); });
  const text = view.container.querySelector<HTMLTextAreaElement>(".agent-file textarea")!;
  const backups = 'fallbackModels: [{"model":"openai/gpt-5","harness":"codex"},{"model":"anthropic/claude-sonnet","harness":"claude"}]';
  await act(async () => { typeInto(text, text.value.replace(/\n---\n/, `\n${backups}\n---\n`)); await delay(10); });
  assert.equal(view.container.querySelector(".agent-file-error"), null);
  await act(async () => { buttonNamed(view.container, "Edit as a form")!.click(); await delay(20); });
  await openRow(view.container, "model");
  assert.equal(identity().querySelectorAll(".agent-backup").length, 2);
  assert.equal(buttonNamed(identity(), "Move up: Backup 1")!.disabled, true);
  await act(async () => { buttonNamed(identity(), "Move down: Backup 1")!.click(); await delay(10); });

  const allowed = await openRow(view.container, "allowed");
  const full = () => allowed.querySelector<HTMLInputElement>('input[value="all"]')!;
  await act(async () => { full().click(); await delay(20); });
  assert.match(allowed.textContent ?? "", /run any command, change files and use the network without asking/);
  assert.equal(full().checked, false, "it is not chosen before the person confirms");
  await act(async () => { buttonNamed(allowed, "Allow everything")!.click(); await delay(20); });
  assert.equal(full().checked, true);

  await act(async () => { buttonNamed(view.container, "Activate")!.click(); await delay(30); });
  const created = server.writes.find((write) => write.url === "/api/schedule")!;
  assert.deepEqual(created.body.fallbackModels, [
    { providerID: "anthropic", modelID: "claude-sonnet", harnessId: "claude" },
    { providerID: "openai", modelID: "gpt-5", harnessId: "codex" },
  ]);
  assert.equal(created.body.permissions, "all");
  await view.unmount();
});

test("settings are folded rows, one open at a time; fine-tuning opens on demand and is remembered", async () => {
  resetRegistry();
  localStorage.removeItem("polyth.agents.advancedSettings");
  seedProject("ag-simple", "Simple");
  activateProject("ag-simple");
  fakeServer();
  const view = await mounted(agentsPage().element);
  await act(async () => { await delay(30); });
  await act(async () => { buttonNamed(view.container, /Nightly release captain/)!.click(); await delay(20); });
  const rows = () => [...view.container.querySelectorAll<HTMLElement>(".agent-fold")].map((row) => row.dataset.part);
  const open = () => [...view.container.querySelectorAll<HTMLElement>(".agent-fold")].filter((row) => row.querySelector(".agent-fold-panel")).map((row) => row.dataset.part);
  assert.deepEqual(rows(), ["look", "charter", "when", "model", "allowed", "notify"]);
  assert.deepEqual(open(), [], "nothing is open: every row says its value");
  await openRow(view.container, "when");
  await openRow(view.container, "notify");
  assert.deepEqual(open(), ["notify"], "one opens, the other closes");
  await openRow(view.container, "limits");
  assert.deepEqual(rows(), ["look", "charter", "when", "model", "allowed", "notify", "wakes", "memory", "failures", "limits", "review", "file"]);
  assert.equal(localStorage.getItem("polyth.agents.advancedSettings"), "1");
  await view.unmount();
});

/** A saved agent with its settings page open. */
async function settingsOf(project: string, extra: Partial<ScheduleTaskDto> = {}) {
  resetRegistry();
  seedProject(project, "Settings");
  activateProject(project);
  const id = `agent-${project}`;
  const server = fakeServer([{ ...taskFor(project, "Watch the prices."), id, title: "Price watcher", runs: 1, ...extra }]);
  const page = agentsPage(id);
  const view = await mounted(page.element);
  await act(async () => { await delay(30); });
  await openAgentPart(view.container, "Settings");
  const patches = () => server.writes.filter((write) => write.url === `/api/schedule/${id}`).map((write) => write.body);
  const saved = () => view.container.querySelector(".agent-saved")?.textContent ?? "";
  return { view, patches, saved, sessions: page.sessions, writes: server.writes };
}

test("a choice in the settings is saved at once, alone, and can be taken back", async (t) => {
  const { view, patches, saved } = await settingsOf("ag-auto");
  t.after(() => view.unmount());
  const notify = await openRow(view.container, "notify");
  await act(async () => { notify.querySelector<HTMLInputElement>('input[value="off"]')!.click(); await delay(40); });
  assert.deepEqual(patches(), [{ notify: "off" }], "only what was changed is sent");
  assert.match(saved(), /Saved/);
  await act(async () => { buttonNamed(view.container.querySelector(".agent-saved")!, "Undo")!.click(); await delay(40); });
  assert.equal(patches().length, 2);
  assert.notEqual(patches()[1]!.notify, "off");
  assert.equal(view.container.querySelector<HTMLInputElement>('[data-part="notify"] input[value="off"]')!.checked, false);
});

test("the weekly review is on until it is switched off; its row leads to the last one and begins one more", async (t) => {
  const ran = { runId: "r1", startedAt: Date.now() - 3_600_000, status: "ok" as const };
  const { view, patches, sessions, writes } = await settingsOf("ag-review", {
    history: [ran], lastReview: { at: Date.now(), sessionId: "the-review", state: "done", proposed: 2 },
  });
  t.after(() => view.unmount());
  const review = await openRow(view.container, "review");
  assert.equal(review.querySelector(".agent-fold-value")!.textContent, "standard");
  const last = buttonNamed(review, /suggestions: 2$/)!;
  await act(async () => { last.click(); await delay(10); });
  assert.deepEqual(sessions, ["the-review"]);
  await act(async () => { review.querySelector<HTMLElement>('[role="switch"]')!.click(); await delay(40); });
  assert.deepEqual(patches(), [{ review: "off" }]);
  assert.equal(view.container.querySelector('[data-part="review"] .agent-fold-value')!.textContent, "off");
  await act(async () => { buttonNamed(view.container.querySelector('[data-part="review"]')!, "Review now")!.click(); await delay(40); });
  assert.ok(writes.some(({ url }) => url.endsWith("/review")), "by hand it runs even when the weekly one is off");
  assert.match(view.container.querySelector('[data-part="review"]')!.textContent!, /In progress/);
  assert.equal(buttonNamed(view.container.querySelector('[data-part="review"]')!, "Review now")!.disabled, true);
});

test("an agent that has not worked this week has nothing to review, and one of the repository is not reviewed", async () => {
  const idle = await settingsOf("ag-idle", { history: [{ runId: "r1", startedAt: Date.now() - 9 * 86_400_000, status: "ok" }] });
  const row = await openRow(idle.view.container, "review");
  assert.equal(buttonNamed(row, "Review now")!.disabled, true);
  assert.match(row.textContent!, /has not worked in the last week/);
  await idle.view.unmount();

  const kept = await settingsOf("ag-file", { source: "loop-file" } as Partial<ScheduleTaskDto>);
  await openRow(kept.view.container, "file");
  assert.equal(kept.view.container.querySelector('[data-part="review"]'), null);
  await kept.view.unmount();
});

test("a name is saved when the field is left, instructions only when confirmed, full access only when agreed to", async (t) => {
  const { view, patches } = await settingsOf("ag-words");
  t.after(() => view.unmount());
  const name = (await openRow(view.container, "look")).querySelector<HTMLInputElement>("input")!;
  await act(async () => { name.focus(); typeInto(name, "Price guard"); await delay(20); });
  assert.deepEqual(patches(), [], "nothing is sent while it is being typed");
  await act(async () => { name.blur(); await delay(40); });
  assert.deepEqual(patches(), [{ title: "Price guard" }]);

  const words = () => view.container.querySelector<HTMLTextAreaElement>('[data-part="charter"] textarea')!;
  await openRow(view.container, "charter");
  await act(async () => { words().focus(); typeInto(words(), "Watch the prices twice."); words().blur(); await delay(40); });
  assert.equal(patches().length, 1, "leaving the field does not save half a thought");
  assert.ok(view.container.querySelector(".standing-actions[data-marked]"), "the sign of the page is marked");
  await openRow(view.container, "when");
  await openRow(view.container, "charter");
  assert.equal(words().value, "Watch the prices twice.", "the words wait in the closed row");
  await act(async () => { buttonNamed(view.container.querySelector('[data-part="charter"]')!, "Done")!.click(); await delay(40); });
  assert.deepEqual(patches()[1], { prompt: "Watch the prices twice." });

  const allowed = await openRow(view.container, "allowed");
  await act(async () => { allowed.querySelector<HTMLInputElement>('input[value="all"]')!.click(); await delay(40); });
  assert.equal(patches().length, 2, "a press alone gives nothing away");
  await act(async () => { buttonNamed(allowed, "Allow everything")!.click(); await delay(40); });
  assert.deepEqual(patches()[2], { permissions: "all" });
});

test("a refused change stays on the page, says why and is sent again or dropped", async (t) => {
  const { view, saved } = await settingsOf("ag-refuse");
  t.after(() => view.unmount());
  const served = globalThis.fetch;
  let refuse = true;
  let asked = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "PATCH") return served(input, init);
    asked += 1;
    return refuse ? response({ error: "Scheduler is busy" }, 409) : served(input, init);
  }) as typeof fetch;
  const notify = await openRow(view.container, "notify");
  const off = () => notify.querySelector<HTMLInputElement>('input[value="off"]')!;
  await act(async () => { off().click(); await delay(40); });
  assert.match(saved(), /Scheduler is busy/);
  assert.equal(off().checked, true, "the choice is still there");
  assert.equal(asked, 1, "it is not sent again by itself");
  await act(async () => { buttonNamed(view.container, "Discard changes")!.click(); await delay(20); });
  assert.equal(off().checked, false);
  assert.equal(saved(), "");
  await act(async () => { off().click(); await delay(40); });
  refuse = false;
  await act(async () => { buttonNamed(view.container, "Retry")!.click(); await delay(40); });
  assert.match(saved(), /Saved/);
  assert.equal(asked, 3);
});

test("a saved webhook wake whose address is gone gets a new one, and nothing else is saved with it", async () => {
  resetRegistry();
  seedProject("ag-renew", "Renew");
  activateProject("ag-renew");
  const hooked = {
    ...taskFor("ag-renew", "React to deploys."), id: "agent-renew", title: "Deploy watcher", runs: 1, manualOnly: true,
    eventTriggers: [{ id: "webhook", kind: "webhook" as const, hasToken: true, pace: { quietMs: 60_000, coalesce: "latest" as const, maxPerHour: 6 } }],
  };
  const server = fakeServer([hooked]);
  const view = await mounted(agentsPage("agent-renew").element);
  await act(async () => { await delay(30); });
  await openAgentPart(view.container, "Settings");
  await openRow(view.container, "wakes");
  await act(async () => { view.container.querySelector<HTMLButtonElement>(".agent-wake-title")!.click(); await delay(10); });
  const hook = () => view.container.querySelector(".agent-hook")!;
  assert.match(hook().textContent ?? "", /shown only once/);
  assert.match(hook().textContent ?? "", /POST/, "it says how to call the address");

  await act(async () => { buttonNamed(hook(), "Get a new address")!.click(); await delay(10); });
  await act(async () => { resolveAlert(true); await delay(30); });
  const patch = server.writes.find((write) => write.url === "/api/schedule/agent-renew")!;
  assert.deepEqual(Object.keys(patch.body), ["eventTriggers"], "only the wakes are saved");
  const sent = (patch.body.eventTriggers as Array<{ id: string; hasToken?: boolean }>)[0]!;
  assert.equal(sent.id, "webhook-r2", "a new id issues a new address");
  assert.equal(sent.hasToken, undefined);
  assert.match(hook().querySelector("code")!.textContent ?? "", /\/hooks\/schedule\/tok_y{40}$/);
  await view.unmount();
});
