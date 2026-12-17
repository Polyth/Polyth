// The intake flow and the plan-waiting gate mounted for real (React in happy-dom),
// against a small stateful fake server: asserted are the routes and bodies that leave the browser.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { CoachHomeDto, CoachIntakeDto, CoachProposalDto } from "../widgets/api.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event, KeyboardEvent: dom.KeyboardEvent,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: CoachWorkspace } = await import("../widgets/CoachWorkspace.tsx");
const { default: PlanGate } = await import("../widgets/PlanGate.tsx");
const { createCoachApi } = await import("../widgets/api.ts");
const { createCoachJourneyApi } = await import("../widgets/journeyApi.ts");
const { createCoachClient } = await import("../widgets/store.ts");

type Props = Record<string, unknown> & { children?: ReactNode };
const ui = {
  Button: ({ children, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", ...rest }, children),
  IconButton: ({ label, icon: _i, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", "aria-label": label, ...rest }),
  TextInput: (props: Props) => h("input", props),
  Textarea: ({ autoGrow: _a, minRows: _n, maxRows: _m, ...rest }: Props) => h("textarea", rest),
  Select: () => null,
  Menu: () => null,
};

interface Call { method: string; path: string; body?: Record<string, unknown> }
function fakeServer(options: { intake?: CoachIntakeDto | null; state?: "new" | "started" | "complete"; proposals?: CoachProposalDto[]; busy?: () => boolean; buildFails?: boolean; whisper?: string } = {}) {
  const calls: Call[] = [];
  const store = { intake: options.intake === undefined ? null : options.intake, state: options.state ?? "new" };
  const home = (): CoachHomeDto => ({
    revision: 1, date: "2026-09-10",
    profile: { tone: "balanced", initiative: "balanced", timeZone: "Europe/Kyiv", challengeAssumptions: false, onboardingState: store.state, updatedAt: 1 },
    today: { actions: [], total: 0, routines: [] },
    attention: { overdue: [], overdueTotal: 0, overloaded: false },
    upcoming: { items: [], total: 0 },
    activeGoals: [], activeGoalTotal: 0, suggestionCount: 0, reviewDue: false,
  });
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    const [bare] = path.split("?");
    if (bare === "/api/personal-coach/home") return home();
    if (bare === "/api/personal-coach/intake" && method === "GET") return { intake: store.intake };
    if (bare === "/api/personal-coach/intake" && method === "PUT") { store.intake = { ...store.intake, ...(body!.intake as CoachIntakeDto), updatedAt: 5 }; return { intake: store.intake }; }
    if (bare === "/api/personal-coach/intake/plan") {
      if (options.buildFails) throw new Error("offline");
      store.state = "started";
      return { sessionId: "s1" };
    }
    if (bare === "/api/personal-coach/proposals") return { proposals: options.proposals ?? [] };
    if (bare === "/api/personal-coach/conversations") {
      return {
        today: "2026-09-10",
        conversations: [{ sessionId: "s1", kind: "day", dayKey: "2026-09-10", title: "Coach", updatedAt: 1, busy: options.busy?.() ?? false }],
        ...(options.whisper ? { whisper: { sessionId: "s1", text: options.whisper, at: 1, replying: false } } : {}),
      };
    }
    if (bare === "/api/personal-coach/session") return { sessionId: "s1" };
    return {};
  };
  const transport = {
    get: (p: string) => route("GET", p), post: (p: string, b?: unknown) => route("POST", p, b as Record<string, unknown>),
    put: (p: string, b?: unknown) => route("PUT", p, b as Record<string, unknown>), patch: (p: string, b?: unknown) => route("PATCH", p, b as Record<string, unknown>),
    delete: (p: string) => route("DELETE", p),
  };
  return { calls, transport };
}

const settle = async (rounds = 4) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
const text = (el: ParentNode) => (el as HTMLElement).textContent ?? "";
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const typeInto = (el: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const button = (c: ParentNode, label: string) => [...c.querySelectorAll("button")].find((b) => text(b) === label) as HTMLButtonElement | undefined;

async function mount(options: Parameters<typeof fakeServer>[0] = {}, gate?: { pollMs: number; waitMs: number }) {
  const server = fakeServer(options);
  const opened: string[] = [];
  const api = createCoachJourneyApi(createCoachApi("p1", server.transport as never), "p1", server.transport as never);
  const client = createCoachClient({ api, openSession: async (id) => { opened.push(id); }, friendlyError: (a, c) => `${a}: ${(c as Error).message}` });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const base = { api, client, ui, friendlyError: (a: string) => a, openSettings: () => {} };
  await act(async () => {
    root.render(gate
      ? h(PlanGate as never, { ...base, timeZone: "UTC", onManual: () => {}, renderPlan: (p: CoachProposalDto[]) => h("p", { className: "plan-stub" }, `plan:${p.length}`), ...gate } as never)
      : h(CoachWorkspace as never, base as never));
  });
  await settle();
  return { ...server, opened, container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

const segments = (c: ParentNode) => [...c.querySelectorAll(".coach-intake-progress span")].map((s) => s.getAttribute("data-state"));
const putBodies = (calls: Call[]) => calls.filter((c) => c.method === "PUT").map((c) => c.body!.intake as CoachIntakeDto);

const tile = (c: ParentNode, area: string) => c.querySelector<HTMLButtonElement>(`[data-area="${area}"]`)!;
const keydown = (el: Element, key: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

test("stage 1 shows five progress segments, six area tiles, needs a goal; a pick reveals examples, an example fills the goal and Next saves the area with stage 2", async () => {
  const view = await mount();
  try {
    assert.deepEqual(segments(view.container), ["current", "todo", "todo", "todo", "todo"]);
    assert.match(text(view.container), /What would you like help with\?/);
    const tiles = [...view.container.querySelectorAll('[role="radiogroup"] [role="radio"]')];
    assert.equal(tiles.length, 6);
    assert.equal(view.container.querySelector(".coach-intake-examples"), null, "no examples before a pick");
    assert.equal(view.container.querySelector("textarea")!.getAttribute("placeholder"), "Or in your own words: what do you want to achieve?");
    assert.equal(button(view.container, "Next")!.disabled, true);
    await click(tile(view.container, "learning"));
    assert.equal(tile(view.container, "learning").getAttribute("aria-checked"), "true");
    assert.deepEqual([...view.container.querySelectorAll(".coach-intake-examples .coach-intake-chip")].map(text), ["Speak Spanish by summer", "Finish an online course", "Read 20 pages a day"]);
    assert.equal(view.container.querySelector("textarea")!.getAttribute("placeholder"), "Speak Spanish by summer");
    await click(button(view.container, "Finish an online course"));
    assert.equal(view.container.querySelector("textarea")!.value, "Finish an online course");
    await click(button(view.container, "Next"));
    await settle();
    assert.deepEqual(putBodies(view.calls), [{ area: "learning", goal: "Finish an online course", stage: 2 }]);
    assert.match(text(view.container), /Where are you starting from\? Numbers help: “I know 300 words”, “2 lessons of 10”\./);
    assert.deepEqual(segments(view.container), ["done", "current", "todo", "todo", "todo"]);
  } finally { await view.unmount(); }
});

test("arrow keys move the tile selection; without a pick the start examples are generic", async () => {
  const view = await mount({ intake: { goal: "x", stage: 2 } });
  try {
    assert.match(text(view.container), /“2 hours of Spanish a week”, “8 push-ups”, “no applications yet”/);
  } finally { await view.unmount(); }
  const first = await mount();
  try {
    await click(tile(first.container, "health"));
    await keydown(tile(first.container, "health"), "ArrowRight");
    assert.equal(tile(first.container, "fitness").getAttribute("aria-checked"), "true");
    assert.equal(tile(first.container, "health").getAttribute("aria-checked"), "false");
    await keydown(tile(first.container, "fitness"), "ArrowLeft");
    await keydown(tile(first.container, "health"), "ArrowLeft");
    assert.equal(tile(first.container, "habit").getAttribute("aria-checked"), "true", "wraps around");
  } finally { await first.unmount(); }
});

test("the pain chip follows the area; 'Not sure where to start' is always there", async () => {
  const learning = await mount({ intake: { goal: "x", area: "learning", stage: 4 } });
  try {
    assert.equal(button(learning.container, "Pain or injury"), undefined);
    assert.ok(button(learning.container, "Not sure where to start"));
  } finally { await learning.unmount(); }
  const body = await mount({ intake: { goal: "x", area: "fitness", stage: 4 } });
  try { assert.ok(button(body.container, "Pain or injury")); } finally { await body.unmount(); }
  const none = await mount({ intake: { goal: "x", stage: 4 } });
  try { assert.ok(button(none.container, "Pain or injury")); } finally { await none.unmount(); }
});

test("a reload resumes at the saved stage with the saved answers", async () => {
  const view = await mount({ intake: { goal: "Run 5 km", startingPoint: "Tried and stopped", stage: 3 } });
  try {
    assert.match(text(view.container), /How much time a day is realistic\?/);
    await click(button(view.container, "Back"));
    assert.equal(view.container.querySelector("textarea")!.value, "Tried and stopped");
  } finally { await view.unmount(); }
});

test("week and obstacle chips toggle; 'Nothing so far' is exclusive; the last stage builds the plan and waits", async () => {
  const view = await mount({ intake: { goal: "Run 5 km", stage: 3 } });
  try {
    await click(button(view.container, "30 min"));
    await click(button(view.container, "Morning"));
    await click(button(view.container, "Evening"));
    await click(button(view.container, "Morning"));
    await click(button(view.container, "Mon"));
    await click(button(view.container, "Sun"));
    await click(button(view.container, "Next"));
    await settle();
    assert.deepEqual(putBodies(view.calls).at(-1), { goal: "Run 5 km", minutesPerDay: 30, preferredTimes: ["evening"], days: [1, 0], stage: 4 });
    await click(button(view.container, "I forget"));
    await click(button(view.container, "Tiredness"));
    await click(button(view.container, "Nothing so far"));
    assert.equal(button(view.container, "I forget")!.getAttribute("aria-pressed"), "false");
    await click(button(view.container, "Next"));
    await settle();
    assert.deepEqual(putBodies(view.calls).at(-1)!.obstacles, ["none"]);
    assert.match(text(view.container), /How should I coach you\?/);
    await click(view.container.querySelector('[role="radio"]:nth-of-type(3)'));
    assert.equal(button(view.container, "Build my plan")!.disabled, false);
    await click(button(view.container, "Build my plan"));
    await settle();
    const plan = view.calls.find((c) => c.path === "/api/personal-coach/intake/plan")!;
    assert.equal(plan.method, "POST");
    assert.match(String(plan.body!.timeZone), /\S/);
    assert.equal(plan.body!.displayText, "Build my plan");
    assert.equal(putBodies(view.calls).at(-1)!.style, "direct");
    assert.match(text(view.container), /Your coach is putting your plan together…/);
  } finally { await view.unmount(); }
});

test("a failed build keeps the person on the last question with an alert", async () => {
  const view = await mount({ intake: { goal: "Run", stage: 5 }, buildFails: true });
  try {
    await click(button(view.container, "Build my plan"));
    await settle();
    assert.match(text(view.container.querySelector('[role="alert"]')!), /Couldn't start your plan/);
    assert.ok(button(view.container, "Build my plan"));
  } finally { await view.unmount(); }
});

test("waiting ends into the plan once pending proposals appear and the coach is idle", async () => {
  const proposals = [{ id: "p1", type: "goal", payload: { title: "Run" }, status: "pending", createdAt: 1, updatedAt: 1 }] as CoachProposalDto[];
  const view = await mount({ proposals }, { pollMs: 10, waitMs: 60_000 });
  try {
    await settle(6);
    assert.equal(text(view.container.querySelector(".plan-stub")!), "plan:1");
  } finally { await view.unmount(); }
});

test("an idle chat with no proposals ends the wait in the fallback with the coach's message and a reply box", async () => {
  const view = await mount({ whisper: "How many days a week can you run?" }, { pollMs: 10, waitMs: 60_000 });
  try {
    await settle(8);
    assert.match(text(view.container), /Your coach needs one more detail/);
    assert.match(text(view.container), /How many days a week can you run\?/);
    await typeInto(view.container.querySelector("textarea")!, "Three");
    await click(button(view.container, "Send"));
    await settle();
    const sent = view.calls.find((c) => c.path === "/api/personal-coach/session")!;
    assert.equal(sent.body!.text, "Three");
    const before = view.opened.length;
    await click(button(view.container, "Open the conversation"));
    assert.deepEqual(view.opened.slice(before), ["s1"]);
  } finally { await view.unmount(); }
});

test("a coach that is still busy after the wait limit also hands over the conversation", async () => {
  const view = await mount({ busy: () => true }, { pollMs: 10, waitMs: 60 });
  try {
    assert.match(text(view.container), /putting your plan together/);
    await settle(12);
    assert.match(text(view.container), /Your coach needs one more detail/);
  } finally { await view.unmount(); }
});
