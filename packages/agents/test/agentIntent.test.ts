// «Відкрити» on a reminder: from the intent to the matter in its agent's conversation.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import type { StandingMatterDto } from "@polyth/contracts/standing";
import type { WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
// A notice is pressed on a phone.
Object.assign(dom, { matchMedia: (query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} }) });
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
const { setLocale } = await import("../../../apps/web/src/i18n/index.ts");
const { deliverPackageIntent, onPackageIntent } = await import("@polyth/web-sdk/package-intents");
const { default: AgentScreen } = await import("../widgets/AgentScreen.tsx");
const { resetAgentStreams } = await import("../widgets/agentStanding.ts");
const { openAgentIntent, openAgentNotice } = await import("../widgets/agentActions.ts");
const { putAgent, takeAgentPageRequest } = await import("../widgets/agentsStore.ts");
const { answerStanding } = await import("./fakeStanding.ts");
setLocale("en");

const DAY = 86_400_000;
const now = Date.now();
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeHost() {
  const opened: unknown[] = [];
  const host = {
    ui: { Slot: () => null },
    store: { subscribe: () => () => {}, getSnapshot: () => ({ activePage: null }) },
    navigation: { openPage: (...args: unknown[]) => { opened.push(args); return true; }, closePage: () => {} },
    conversation: { openSession: async () => undefined },
    sessions: { get: () => undefined, subscribe: () => () => {} },
  } as unknown as WebPackageHost;
  return { host, opened };
}

test("an intent opens the agent's page, at the matter or not, and anything else opens nothing", () => {
  const { host, opened } = fakeHost();
  const go = (intent: string) => [openAgentIntent(host, { projectId: "p", intent }), takeAgentPageRequest()];
  assert.deepEqual(go("matter:loop:a:matter_1"), [true, { agentId: "loop:a", tab: "conversation", matter: { id: "matter_1" } }]);
  assert.deepEqual(go("agent:loop:a"), [true, { agentId: "loop:a", tab: "conversation", latest: true }], "a notice of its page is about the newest");
  assert.deepEqual(go("matters:loop:a"), [true, { agentId: "loop:a", tab: "conversation", matter: "list" }]);
  assert.deepEqual(opened, [["agents", "loop:a", { projectId: "p" }], ["agents", "loop:a", { projectId: "p" }], ["agents", "loop:a", { projectId: "p" }]]);
  for (const intent of ["", "today", "matter:", "matter:a", "matters:", "agent:"]) assert.deepEqual(go(intent), [false, null], intent);
  assert.equal(opened.length, 3);
});

test("pressed while Polyth was closed: it waits until the package listens", () => {
  const { host, opened } = fakeHost();
  deliverPackageIntent("agents", { projectId: "p", intent: "matters:a" });
  onPackageIntent("agents", (intent) => { openAgentIntent(host, intent); })();
  assert.deepEqual([opened.length, takeAgentPageRequest()?.agentId], [1, "a"]);
});

/** What stands open after such an intent: the page of a matter, the list, or only the conversation. */
async function shown(matter: Partial<StandingMatterDto> | null, intent = "matter:agent-1:matter_1"): Promise<string> {
  resetAgentStreams();
  const agent = {
    id: "agent-1", projectId: "p", title: "Stock keeper", prompt: "Check stock.", kind: "every", everyMinutes: 60, enabled: true, createdAt: 1, updatedAt: 1,
    seenAt: now, target: { mode: "dedicated-session" }, history: [1, 9].map((ago) => ({ runId: `r${ago}`, startedAt: now - ago * DAY, finishedAt: now - ago * DAY + 1, status: "ok", trigger: "schedule", signal: "report", report: "Counted." })),
  } as unknown as ScheduleTaskDto;
  const one: StandingMatterDto | null = matter && { id: "matter_1", sessionId: "s1", title: "Letter", at: now - 9 * DAY, spokeAt: now - 9 * DAY, line: "Ready", said: "result", ...matter };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://x");
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("-standing/matters")) return json({ matters: one ? [one] : [] });
    const standing = await answerStanding([agent], input, now);
    if (!standing || !url.pathname.endsWith("/day")) return standing ?? json({});
    const page = await standing.json() as { days: Array<{ day: string; entries: unknown[] }> };
    const on = new Intl.DateTimeFormat("sv-SE").format(one?.spokeAt ?? 0);
    for (const day of page.days) if (one && day.day === on) day.entries.push({ id: `matter:${one.id}`, kind: "matter", at: one.spokeAt, data: { matter: one.id } });
    return json(page);
  }) as typeof fetch;
  const { host } = fakeHost();
  openAgentIntent(host, { projectId: "p", intent });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(AgentScreen, { host, agent, error: null, onDismissError: () => {}, onReview: () => {}, settings: null, settingsDirty: false } as never)); await delay(300); });
  try {
    const stands = () => container.querySelector(".matter-page h2")?.textContent ?? (container.querySelector(".matters") ? "list" : "conversation");
    const first = stands();
    if (first !== "conversation") {
      // Back, and the same notice pressed again.
      await act(async () => {
        if (first === "list") container.querySelector<HTMLElement>(".standing-door")!.click(); else window.history.back();
        await delay(60);
      });
      await act(async () => { await delay(500); });
      assert.equal(stands(), "conversation");
      await act(async () => { openAgentIntent(host, { projectId: "p", intent }); await delay(200); });
      assert.equal(stands(), first, "pressed again it goes again");
    }
    assert.ok(container.querySelector(".standing"), "the conversation is there");
    assert.ok(container.querySelector(".standing-head .agents-nav-button"), "the page took the chat's place, so it brings the way back to the navigator");
    return first;
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    window.history.replaceState(null, "");
  }
}

test("a notice opens the page of its matter, or the list; one that is closed or gone leaves the conversation", async () => {
  assert.equal(await shown({}), "Letter");
  assert.equal(await shown({}, "matters:agent-1"), "list");
  assert.equal(await shown({ closedAt: now }), "conversation");
  assert.equal(await shown(null), "conversation");
});

test("a notification of a run opens its agent's conversation at the newest; a session of no agent is left to Chat", async () => {
  const lists: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => { lists.push(String(input)); return new Response("{}", { status: 503 }); }) as typeof fetch;
  const agent = { id: "a", projectId: "p", title: "Stock keeper", prompt: "", kind: "every", enabled: true, createdAt: 1, updatedAt: 1, target: { mode: "dedicated-session" }, lastSessionId: "s2", history: [{ runId: "r", sessionId: "s1", startedAt: 1, status: "ok" }] } as unknown as ScheduleTaskDto;
  putAgent(agent);
  putAgent({ ...agent, id: "message", target: { mode: "existing-session" }, lastSessionId: "chat", history: [] } as unknown as ScheduleTaskDto);
  const { host, opened } = fakeHost();
  for (const sessionId of ["s1", "s2"]) {
    assert.equal(await openAgentNotice(host, { sessionId }), true);
    assert.deepEqual(takeAgentPageRequest(), { agentId: "a", tab: "conversation", latest: true });
  }
  assert.equal(lists.length, 0, "the list is read only for a run it does not have");
  assert.deepEqual(opened, [["agents", "a", { projectId: "p" }], ["agents", "a", { projectId: "p" }]]);
  assert.equal(await openAgentNotice(host, { sessionId: "chat" }), false);
  assert.equal(opened.length, 2);
  assert.ok(lists.length > 0);
});
