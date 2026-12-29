// The model and harness in an agent's composer: there as in every chat, until the
// agent's settings ask for a plain field. What is chosen there is its saved route.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import type { HarnessSelection, Project, SpaceContext } from "@polyth/contracts";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, File: dom.File, Event: dom.Event,
  getComputedStyle: dom.getComputedStyle.bind(dom),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (callback: FrameRequestCallback) => { callback(0); return 1; } });
Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The catalog's transport keeps the fetch it is loaded with, so that one asks the test's server of the moment.
let server: typeof fetch = async () => new Response("{}", { status: 404 });
globalThis.fetch = ((input, init) => server(input, init)) as typeof fetch;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { activateProject, applyProjectUpsert, getState } = await import("../../../apps/web/src/store.ts");
const { default: AgentsPage } = await import("../widgets/AgentsPage.tsx");
const { resetAgentStreams } = await import("../widgets/agentStanding.ts");
const { agentsSnapshot } = await import("../widgets/agentsStore.ts");
const { draftFromTask, draftToInput, draftToSpec, emptyDraft, routeWithHarness, routeWithModel, specToDraft } = await import("../widgets/agentModel.ts");
const { createScheduleService } = await import("../src/index.ts");
const { scheduleRoutes } = await import("../src/serverEntry.ts");
const { answerStanding } = await import("./fakeStanding.ts");

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const response = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const OPUS = { providerID: "anthropic", modelID: "opus", harnessId: "claude-code" };
const agent = (over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto => ({
  id: "agent-route", projectId: "pr-home", title: "Stock keeper", prompt: "Check stock.", kind: "every", everyMinutes: 60,
  cadence: { kind: "every", everyMinutes: 60 }, enabled: true, createdAt: 1, updatedAt: 1, nextRunAt: Date.now() + 3_600_000, runs: 1,
  target: { mode: "dedicated-session" }, seenAt: Date.now(), history: [],
  model: OPUS, harness: { mode: "pinned", harnessId: "claude-code" }, ...over,
});

const NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
const MODELS: Record<string, Array<[string, string, string, string[]?]>> = {
  "claude-code": [["anthropic", "opus", "Claude Opus", ["low", "high"]], ["anthropic", "sonnet", "Claude Sonnet"]],
  codex: [["openai", "gpt-codex", "GPT Codex"]],
};
const snapshot = (id: string) => ({
  identity: { id, name: NAMES[id], integration: "native" },
  availability: { harnessId: id, installed: true, authenticated: true, healthy: true, state: "ready", checkedAt: Date.now() },
  policy: { enabled: true, priority: 0, autoSelect: true }, context: {},
  catalog: { models: MODELS[id]!.map(([providerID, modelID, name, variants]) => ({ harnessId: id, providerID, modelID, name, connected: true, ...(variants ? { variants } : {}) })), agents: [] },
});

type Write = { method: string; url: string; body: Record<string, unknown> };
/** One agent, kept as the server keeps it; `patch` may answer a change in its place. */
async function agentPage(start: ScheduleTaskDto, patch: (body: Record<string, unknown>) => Promise<Response | void> | Response | void = () => undefined) {
  localStorage.clear();
  resetAgentStreams();
  applyProjectUpsert({ id: "pr-home", name: "Home", path: "/tmp/pr-home", createdAt: 1 });
  activateProject("pr-home");
  let task = start;
  const writes: Write[] = [];
  server = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const standing = await answerStanding([task], input);
    if (standing) return standing;
    if (url.startsWith("/api/harnesses/roster")) return response(Object.keys(NAMES).map((id) => { const { identity, policy } = snapshot(id); return { identity, policy }; }));
    if (url.startsWith("/api/harnesses/snapshots")) {
      const wanted = new URL(url, "http://x").searchParams.get("harnessId");
      return response(Object.keys(NAMES).filter((id) => !wanted || id === wanted).map(snapshot));
    }
    if (url === "/api/schedule") return response({ tasks: [task], loopErrors: [] });
    if (url === "/api/schedule/sources") return response([]);
    if (method === "GET") return response({});
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    writes.push({ method, url, body });
    if (method === "PATCH") {
      const refused = await patch(body);
      if (refused) return refused;
      const next = Object.fromEntries(Object.entries({ ...task, ...body }).filter(([, value]) => value !== null)) as unknown as ScheduleTaskDto;
      if (!next.simpleComposer) delete next.simpleComposer;
      task = next;
    }
    return response(task);
  }) as typeof fetch;
  // The harness tabs as their package calls back; only what it is told matters here.
  const header: { context?: Record<string, unknown> } = {};
  /** What packages beside the model are told of it. */
  const line: { context?: Record<string, unknown> } = {};
  const host = {
    ui: { Slot: ({ slot, context }: { slot: string; context: Record<string, unknown> }) => {
      if (slot === "modelPicker.header") header.context = context;
      if (slot === "composer.config") line.context = context;
      return null;
    } },
    store: { subscribe: () => () => {}, getSnapshot: () => ({ activePage: null }) },
    navigation: { openPage: () => true, closePage: () => {} },
    conversation: { openSession: async () => undefined },
    sessions: { get: () => undefined, subscribe: () => () => {} },
  } as unknown as WebPackageHost;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(AgentsPage, { host, resource: task.id })); await delay(120); });
  const settle = (ms = 40) => act(async () => { await delay(ms); });
  return {
    container, writes, settle, line,
    saved: () => task,
    patches: () => writes.filter(({ method }) => method === "PATCH").map(({ body }) => body),
    trigger: () => container.querySelector<HTMLButtonElement>(".standing-compose .model-picker-trigger"),
    async pickModel(name: string) {
      await act(async () => { this.trigger()!.click(); await delay(40); });
      const row = [...document.querySelectorAll<HTMLElement>(".model-picker-row")].find((item) => item.textContent?.includes(name))!;
      assert.ok(row, `the picker lists ${name}`);
      await act(async () => { row.click(); await delay(0); });
    },
    async pickHarness(id: string) {
      await act(async () => { this.trigger()!.click(); await delay(40); });
      await act(async () => { (header.context!.onSelectHarness as (next: HarnessSelection) => void)({ mode: "pinned", harnessId: id }); await delay(0); });
      await act(async () => { this.trigger()!.click(); await delay(20); });
    },
    /** One row of the page behind the three dots. */
    async open(part: string) {
      const more = container.querySelector<HTMLButtonElement>(".standing-more-sign")!;
      if (more.getAttribute("aria-expanded") !== "true") await act(async () => { more.click(); await delay(40); });
      const head = container.querySelector<HTMLButtonElement>(`[data-part="${part}"] .agent-fold-head`)!;
      if (head.getAttribute("aria-expanded") !== "true") await act(async () => { head.click(); await delay(40); });
    },
    async talk() {
      const more = container.querySelector<HTMLButtonElement>(".standing-more-sign")!;
      if (more.getAttribute("aria-expanded") === "true") await act(async () => { more.click(); await delay(40); });
    },
    async type(selector: string, value: string) {
      const field = container.querySelector<HTMLTextAreaElement>(selector)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
        field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
        await delay(0);
      });
    },
    async close() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

const settingSwitch = (root: ParentNode) => root.querySelector<HTMLButtonElement>('[data-part="model"] [role="switch"]');
const button = (root: ParentNode, name: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === name);

test("the setting is kept by create and update, comes back in the list, and is absent until asked for", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-simple-composer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project: Project = { id: "prj_a", path: "/a", name: "A", createdAt: 1, spaceId: "spc_a" };
  const file = join(dir, "schedule.json");
  const schedule = createScheduleService({ file, runner: { async run() {} }, now: () => 1_000 });
  const routes = scheduleRoutes({
    schedule,
    forSpace: () => ({ projects: { list: async () => [project], get: async () => project }, sessions: { snapshot: async () => { throw new Error("none"); } } }) as never,
  });
  const space: SpaceContext = { spaceId: "spc_a", spaceSlug: "a", userId: "usr_ada", role: "member", deployment: "server-trusted", storageDir: dir };
  const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
    let answer: unknown;
    await routes({ path, method, url: new URL(`http://localhost${path}`), body: async () => body, json: (_code: number, value: unknown) => { answer = value; }, space } as never);
    return answer as ScheduleTaskDto & { tasks: ScheduleTaskDto[] };
  };
  const listed = async (id: string) => (await call("GET", "/api/schedule")).tasks.find((task) => task.id === id)!;
  const input = { projectId: project.id, prompt: "Watch", kind: "every", everyMinutes: 60 };

  const plain = await call("POST", "/api/schedule", input);
  assert.equal("simpleComposer" in await listed(plain.id), false, "off is absent, as in every task saved before");
  const on = await call("POST", "/api/schedule", { ...input, simpleComposer: true });
  assert.equal((await listed(on.id)).simpleComposer, true);

  await call("PATCH", `/api/schedule/${plain.id}`, { simpleComposer: true });
  await call("PATCH", `/api/schedule/${plain.id}`, { title: "Renamed" });
  await call("PATCH", `/api/schedule/${plain.id}`, { simpleComposer: "no" });
  assert.equal((await listed(plain.id)).simpleComposer, true, "another change, or a value that is none, leaves it");
  assert.equal(createScheduleService({ file, runner: { async run() {} } }).get(plain.id)!.simpleComposer, true, "it outlives a restart");
  await call("PATCH", `/api/schedule/${plain.id}`, { simpleComposer: false });
  assert.equal("simpleComposer" in await listed(plain.id), false);
});

test("the settings draft carries it both ways, and a file neither holds nor drops it", () => {
  assert.equal(emptyDraft("p").simpleComposer, false);
  assert.equal(draftFromTask(agent(), "en").simpleComposer, false);
  const draft = draftFromTask(agent({ simpleComposer: true, cadence: { kind: "cron", expression: "0 9 * * 1", timeZone: "UTC" } }), "en");
  assert.equal(draft.simpleComposer, true);
  assert.equal(draftToInput(draft, true).simpleComposer, true);
  assert.equal(draftToInput({ ...draft, simpleComposer: false }, true).simpleComposer, false, "turning it off is said, not left out");
  const written = draftToSpec(draft, "stock");
  assert.ok("spec" in written);
  assert.equal("simpleComposer" in written.spec, false);
  assert.equal(specToDraft(written.spec, draft, "en").simpleComposer, true);
});

test("another harness lets go of the model it cannot run", () => {
  const route = { model: OPUS, harness: { mode: "auto" as const } };
  assert.deepEqual(routeWithHarness(route, { mode: "pinned", harnessId: "codex" }), { harness: { mode: "pinned", harnessId: "codex" } });
  assert.deepEqual(routeWithHarness(route, { mode: "pinned", harnessId: "claude-code" }).model, OPUS);
  assert.deepEqual(routeWithModel(route, undefined), { harness: { mode: "pinned", harnessId: "claude-code" } }, "the default model of the same harness");
});

test("the composer is the one every chat has, with the agent's route; its settings may ask for a plain field", async () => {
  const page = await agentPage(agent());
  try {
    assert.ok(page.container.querySelector(".standing-compose .composer"), "the chat's own");
    assert.match(page.trigger()!.textContent ?? "", /Claude Opus/);
    assert.equal((page.line.context!.model as { name: string }).name, "Claude Opus", "packages are told of the model beside it, as in a chat");
    await page.type(".standing-compose textarea", "What is low?");

    await page.open("model");
    const toggle = settingSwitch(page.container)!;
    assert.ok(toggle, "it stands in the ordinary settings");
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    await act(async () => { toggle.click(); await delay(60); });
    assert.deepEqual(page.patches(), [{ simpleComposer: true }], "it saves itself, alone");
    assert.equal(page.saved().simpleComposer, true);
    assert.equal(settingSwitch(page.container)!.getAttribute("aria-checked"), "true");

    await page.talk();
    assert.ok(page.container.querySelector(".standing-compose .lean-composer"));
    assert.equal(page.trigger(), null, "a plain field has no choice of model or harness");
    assert.equal(page.container.querySelector<HTMLTextAreaElement>(".standing-compose textarea")!.value, "What is low?", "the words begun stay");
  } finally { await page.close(); }
});

test("how hard the model thinks is chosen beside it and kept in the route", async () => {
  const page = await agentPage(agent());
  const effort = () => page.container.querySelector<HTMLButtonElement>(".standing-compose .composer-effort-trigger");
  try {
    assert.equal(effort()!.textContent, "Auto");
    await act(async () => { effort()!.click(); await delay(20); });
    const high = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((item) => item.textContent === "High")!;
    await act(async () => { high.click(); await delay(40); });
    assert.deepEqual(page.patches(), [{ model: { ...OPUS, variant: "high" }, harness: { mode: "pinned", harnessId: "claude-code" } }]);
    assert.equal(effort()!.textContent, "High");

    await page.pickModel("Claude Sonnet");
    await page.settle();
    assert.equal(effort(), null, "a model without levels offers none");
  } finally { await page.close(); }
});

test("a model or a harness chosen in the composer is the agent's saved route, in its settings too", async () => {
  const page = await agentPage(agent());
  try {
    await page.pickModel("Claude Sonnet");
    await page.settle();
    const [first] = page.patches();
    assert.deepEqual(Object.keys(first!).sort(), ["harness", "model"], "nothing else of the agent is sent");
    assert.equal((first!.model as typeof OPUS).modelID, "sonnet");
    assert.deepEqual(first!.harness, { mode: "pinned", harnessId: "claude-code" });
    assert.match(page.trigger()!.textContent ?? "", /Claude Sonnet/);

    await page.pickHarness("codex");
    await page.settle(80);
    assert.deepEqual(page.patches().at(-1), { model: null, harness: { mode: "pinned", harnessId: "codex" } }, "the other harness's model is let go");
    assert.match(page.trigger()!.textContent ?? "", /Default model/, "no model is claimed that was not chosen");
    await page.pickModel("GPT Codex");
    await page.settle();
    assert.equal(page.saved().model!.modelID, "gpt-codex");

    await page.open("model");
    assert.match(page.container.querySelector(".agent-model")!.textContent ?? "", /GPT Codex/);
  } finally { await page.close(); }
});

test("the choice shows at once, and a refused one is taken back with its reason", async () => {
  let refuse!: () => void;
  const held = new Promise<Response>((resolve) => { refuse = () => resolve(response({ error: "boom", message: "The route could not be saved." }, 500)); });
  const page = await agentPage(agent(), () => held);
  try {
    await page.pickModel("Claude Sonnet");
    assert.match(page.trigger()!.textContent ?? "", /Claude Sonnet/, "it does not wait for the server");
    // Words written meanwhile are for the model on show, so they wait with it.
    await page.type(".standing-compose textarea", "What is low?");
    await act(async () => { page.container.querySelector<HTMLFormElement>(".standing-compose form")!.requestSubmit(); await delay(20); });
    assert.equal(page.writes.some(({ url }) => url.endsWith("/run")), false);

    await act(async () => { refuse(); await delay(60); });
    assert.match(page.trigger()!.textContent ?? "", /Claude Opus/, "the route that is saved");
    assert.equal(agentsSnapshot().agents![0]!.model!.modelID, "opus");
    assert.equal(page.saved().model!.modelID, "opus");
    assert.equal(page.writes.some(({ url }) => url.endsWith("/run")), false, "nothing runs on a model the person did not choose");
    assert.match(page.container.textContent ?? "", /What is low\?/, "the words are kept");
    assert.match(getState().uiError ?? "", /could not be saved/);
  } finally { await page.close(); }
});

test("quick choices are saved in their order, and the last one stays", async () => {
  const waiting: Array<() => void> = [];
  const page = await agentPage(agent(), () => new Promise<void>((resolve) => { waiting.push(resolve); }));
  try {
    await page.pickModel("Claude Sonnet");
    await page.pickModel("Claude Opus");
    await page.settle();
    assert.equal(page.patches().length, 1, "the second waits for the first");
    await act(async () => { waiting.shift()!(); await delay(40); });
    assert.equal(page.patches().length, 2);
    await act(async () => { waiting.shift()!(); await delay(40); });
    assert.equal(page.saved().model!.modelID, "opus");
    assert.match(page.trigger()!.textContent ?? "", /Claude Opus/);
  } finally { await page.close(); }
});

test("settings left unsaved follow the route chosen in the composer instead of undoing it", async () => {
  const page = await agentPage(agent());
  try {
    await page.open("charter");
    await page.type(".agent-charter", "Check stock twice.");
    await page.talk();
    await page.pickModel("Claude Sonnet");
    await page.settle();
    await page.open("model");
    await page.settle();
    assert.match(page.container.querySelector(".agent-model")!.textContent ?? "", /Claude Sonnet/);
    await page.open("charter");
    await act(async () => { button(page.container, "Done")!.click(); await delay(60); });
    assert.deepEqual(page.patches().at(-1), { prompt: "Check stock twice." }, "the route is not sent again");
    assert.equal(page.saved().prompt, "Check stock twice.");
    assert.equal(page.saved().model!.modelID, "sonnet");
  } finally { await page.close(); }
});

test("a change the server refused follows the composer's route and is still not sent by itself", async () => {
  let refused = false;
  const page = await agentPage(agent(), () => {
    if (refused) return undefined;
    refused = true;
    return Promise.resolve(response({ error: "boom", message: "Scheduler is busy." }, 500));
  });
  try {
    await page.open("notify");
    await act(async () => { page.container.querySelector<HTMLInputElement>('[data-part="notify"] input[value="off"]')!.click(); await delay(60); });
    assert.match(page.container.querySelector(".agent-saved")!.textContent ?? "", /Scheduler is busy/);
    await page.talk();
    await page.pickModel("Claude Sonnet");
    await page.settle(80);
    assert.equal(page.patches().length, 2, "the refused change and the route");
    await page.open("notify");
    assert.match(page.container.querySelector(".agent-saved")!.textContent ?? "", /Scheduler is busy/);
    await act(async () => { button(page.container, "Retry")!.click(); await delay(60); });
    assert.deepEqual(page.patches().at(-1), { notify: "off" }, "the route is not sent again");
    assert.equal(page.saved().model!.modelID, "sonnet");
  } finally { await page.close(); }
});

test("a repository agent's route is its file's: its composer is the chat's, and neither the setting nor the picker is offered", async () => {
  const page = await agentPage(agent({ source: "loop-file", sourcePath: ".agents/agents/stock.md", trustState: "trusted-current-version" } as Partial<ScheduleTaskDto>));
  try {
    assert.ok(page.container.querySelector(".standing-compose .composer"));
    assert.equal(page.trigger(), null);
    await page.open("charter");
    assert.ok(page.container.querySelector('[data-part="model"]'), "the model is told");
    assert.equal(settingSwitch(page.container), null);
  } finally { await page.close(); }
});
