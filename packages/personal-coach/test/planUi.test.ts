// The plan screens mounted for real (React in happy-dom): onboarding summary with
// "Start the plan", and the Plan tab with measures. Routes and bodies are asserted.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { CoachGoalDto, CoachHomeDto, CoachProposalDto, CoachRoutineDto } from "../widgets/api.ts";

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
const { createCoachApi } = await import("../widgets/api.ts");
const { createCoachJourneyApi } = await import("../widgets/journeyApi.ts");
const { createCoachClient } = await import("../widgets/store.ts");
const { measureProgress, cadenceLabel } = await import("../widgets/planModel.ts");

type Props = Record<string, unknown> & { children?: ReactNode };
type Entry = { id: string; label: string; onSelect(): void };
const ui = {
  Button: ({ children, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", ...rest }, children),
  IconButton: ({ label, icon: _i, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", "aria-label": label, ...rest }),
  TextInput: (props: Props) => h("input", props),
  Textarea: ({ autoGrow: _a, minRows: _n, maxRows: _m, ...rest }: Props) => h("textarea", rest),
  Select: () => null,
  Menu: ({ entries, children }: Props) => h("div", null,
    (children as unknown as (trigger: object) => ReactNode)({}),
    (entries as Array<Entry | string>).flatMap((e) => typeof e === "string" ? [] : [h("button", { key: e.id, type: "button", "data-entry": e.id, onClick: e.onSelect }, e.label)])),
};

const pendingGoal = { id: "pg", type: "goal", payload: { title: "Run a 5K", targetAt: Date.UTC(2027, 1, 14), measure: { label: "Push-ups", unit: "reps", baseline: 8, target: 20 } }, status: "pending", createdAt: 1, updatedAt: 1 } as CoachProposalDto;
const pendingRoutine = {
  id: "pr", type: "routine",
  payload: {
    title: "Morning run", cadence: { kind: "weekly", days: [5, 1, 3] }, preferredMinuteOfDay: 360, minutes: 20,
    steps: [{ title: "Walk to warm up", minutes: 3, cue: "Easy pace" }, { title: "Push-ups", sets: 3, reps: 10 }, { title: "Jog", minutes: 10 }, { title: "Stretch", minutes: 4 }],
    easy: { minutes: 5, summary: "Just walk around the block" },
  },
  status: "pending", createdAt: 1, updatedAt: 1,
} as CoachProposalDto;

interface Call { method: string; path: string; body?: Record<string, unknown> }
function fakeServer(options: { state?: "started" | "complete"; proposals?: CoachProposalDto[]; goals?: CoachGoalDto[]; routines?: CoachRoutineDto[]; startResult?: Record<string, unknown>; startFails?: boolean } = {}) {
  const calls: Call[] = [];
  const store = { state: options.state ?? "started", goals: options.goals ?? [] };
  const home = (): CoachHomeDto => ({
    revision: 1, date: "2026-09-10",
    profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: store.state, updatedAt: 1 },
    today: { actions: [], total: 0, routines: [] },
    attention: { overdue: [], overdueTotal: 0, overloaded: false },
    upcoming: { items: [], total: 0 },
    activeGoals: store.goals, activeGoalTotal: store.goals.length, suggestionCount: 0, reviewDue: false,
  });
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    const [bare] = path.split("?");
    let m: RegExpMatchArray | null;
    if (bare === "/api/personal-coach/home") return home();
    if (bare === "/api/personal-coach/reminders") return { available: true, prefs: { enabled: true, taskLeadMinutes: null, quietHours: null } };
    if (bare === "/api/personal-coach/proposals") return { proposals: options.proposals ?? [] };
    if (bare === "/api/personal-coach/conversations") return { today: "2026-09-10", conversations: [{ sessionId: "s1", kind: "day", dayKey: "2026-09-10", title: "Coach", updatedAt: 1, busy: false }] };
    if (bare === "/api/personal-coach/goals" && method === "GET") return { goals: store.goals };
    if (bare === "/api/personal-coach/routines") return { routines: options.routines ?? [] };
    if (bare === "/api/personal-coach/commitments") return { commitments: [] };
    if ((m = bare!.match(/proposals\/([^/]+)$/))) return (options.proposals ?? []).find((p) => p.id === m![1]);
    if (bare === "/api/personal-coach/plan/start") {
      if (options.startFails) throw new Error("offline");
      store.state = "complete";
      return options.startResult ?? { profile: home().profile, accepted: ["pg", "pr"], skipped: [], reminders: { evening: true, weekly: true, schedule: "ok" } };
    }
    if ((m = bare!.match(/goals\/([^/]+)\/measure$/)) && method === "POST") {
      const goal = store.goals.find((g) => g.id === m![1])!;
      goal.measure = { ...goal.measure!, current: body!.value as number, currentAt: 1 };
      return { goal, entry: { id: "e1", goalId: goal.id, value: body!.value, createdAt: 1 } };
    }
    if ((m = bare!.match(/goals\/([^/]+)$/)) && method === "PATCH") return { ...store.goals.find((g) => g.id === m![1]), ...body };
    return {};
  };
  const transport = {
    get: (p: string) => route("GET", p), post: (p: string, b?: unknown) => route("POST", p, b as Record<string, unknown>),
    put: (p: string, b?: unknown) => route("PUT", p, b as Record<string, unknown>), patch: (p: string, b?: unknown) => route("PATCH", p, b as Record<string, unknown>),
    delete: (p: string) => route("DELETE", p),
  };
  return { calls, transport };
}

const settle = async (rounds = 5) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
const text = (el: ParentNode) => (el as HTMLElement).textContent ?? "";
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const typeInto = (el: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const button = (c: ParentNode, label: string) => [...c.querySelectorAll("button")].find((b) => text(b) === label) as HTMLButtonElement | undefined;

async function mount(options: Parameters<typeof fakeServer>[0] = {}) {
  const server = fakeServer(options);
  const api = createCoachJourneyApi(createCoachApi("p1", server.transport as never), "p1", server.transport as never);
  const client = createCoachClient({ api, openSession: async () => {}, friendlyError: (a, c) => `${a}: ${(c as Error).message}` });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(h(CoachWorkspace as never, { api, client, ui, friendlyError: (a: string) => a, openSettings: () => {} } as never)); });
  await settle();
  return { ...server, container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

test("progress is direction-aware and clamped; cadence lists days Monday first", () => {
  assert.equal(measureProgress({ baseline: 90, target: 80, current: 85 }), 50);
  assert.equal(measureProgress({ baseline: 8, target: 20, current: 14 }), 50);
  assert.equal(measureProgress({ baseline: 8, target: 20, current: 30 }), 100);
  assert.equal(measureProgress({ baseline: 90, target: 80, current: 95 }), 0);
  assert.equal(measureProgress({ baseline: 8, target: 20 }), 0);
  assert.equal(cadenceLabel({ kind: "weekly", days: [5, 1, 3] }), "Mon, Wed, Fri");
  assert.equal(cadenceLabel({ kind: "weekly", days: [1, 2, 3, 4, 5] }), "Weekdays");
  assert.equal(cadenceLabel({ kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6] }), "Every day");
});

test("onboarding plan: goal with measure, practices that expand into steps, the rhythm defaults", async () => {
  const view = await mount({ proposals: [pendingGoal, pendingRoutine] });
  try {
    const page = text(view.container);
    assert.match(page, /Your plan/);
    assert.match(page, /Built from your answers\. You can change any of it\./);
    assert.match(page, /Goal · by .*2027/);
    assert.match(page, /Run a 5K/);
    assert.match(page, /Push-ups · 8 → 20 reps/);
    assert.match(page, /Morning run/);
    assert.match(page, /Mon, Wed, Fri · 06:00 · 20 min · 4 steps/);
    assert.doesNotMatch(page, /Walk to warm up/, "steps start collapsed");
    await click(button(view.container, "Show steps"));
    const steps = text(view.container);
    assert.match(steps, /Walk to warm up/);
    assert.match(steps, /3 min/);
    assert.match(steps, /Push-ups3 × 10/);
    assert.match(steps, /Easy pace/);
    assert.match(steps, /Easy version · 5 min — Just walk around the block/);
    assert.match(steps, /Before a practice — a reminder with the first step/);
    assert.match(steps, /After a skip — the easy version the same day/);
    assert.match(steps, /21:00 · wrap-up and tomorrow's plan/);
    assert.match(steps, /Sun 18:00 · weekly review/);
    assert.match(steps, /Up to 3 messages a day · quiet 22:00–07:00/);
  } finally { await view.unmount(); }
});

test("Start the plan posts the displayed ids once, then Today shows with a quiet skipped notice", async () => {
  const view = await mount({
    proposals: [pendingGoal, pendingRoutine],
    startResult: { profile: {}, accepted: ["pg"], skipped: ["pr"], reminders: { evening: true, weekly: true, schedule: "unavailable" } },
  });
  try {
    const start = button(view.container, "Start the plan")!;
    await act(async () => { start.click(); start.click(); });
    await settle();
    const posts = view.calls.filter((c) => c.path === "/api/personal-coach/plan/start");
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0]!.body!.proposalIds, ["pg", "pr"]);
    assert.ok(view.container.querySelector("nav"), "the Today page with its word row replaces the plan");
    assert.match(text(view.container), /1 suggestions had already been handled and were left out\. Reminders couldn't be scheduled yet\./);
  } finally { await view.unmount(); }
});

test("a failed start keeps the plan, shows an alert and allows another try", async () => {
  const view = await mount({ proposals: [pendingGoal, pendingRoutine], startFails: true });
  try {
    await click(button(view.container, "Start the plan"));
    await settle();
    assert.match(text(view.container.querySelector('[role="alert"]')!), /Couldn't start the plan/);
    assert.equal(button(view.container, "Start the plan")!.disabled, false);
  } finally { await view.unmount(); }
});

test("Plan tab: goals with direction-aware progress, log a result, pending proposals on top, All goals", async () => {
  const goals: CoachGoalDto[] = [{ id: "g1", title: "Lose weight", status: "active", priority: 3, measure: { label: "Weight", unit: "kg", baseline: 90, target: 80, current: 85, currentAt: 1 } }];
  const view = await mount({ state: "complete", goals, proposals: [pendingRoutine], routines: [{ id: "r1", title: "Evening walk", cadence: { kind: "daily" }, status: "active", minutes: 30 }] });
  try {
    const nav = view.container.querySelector("nav")!;
    assert.deepEqual([...nav.querySelectorAll("a")].map(text), ["Today", "Plan", "Review", "Chats"]);
    await click([...nav.querySelectorAll("a")].find((a) => text(a) === "Plan"));
    await settle();
    const page = text(view.container);
    assert.match(page, /Lose weight/);
    assert.match(page, /Weight · 90 → 80 kg · Now 85 kg/);
    assert.equal(view.container.querySelector('[role="progressbar"][aria-valuenow="50"]')!.getAttribute("aria-label"), "50% of the way");
    assert.match(page, /Evening walk/);
    assert.ok(view.container.querySelector(".coach-proposal-card"), "a pending proposal sits on the tab");
    await click(button(view.container, "Log a result"));
    await typeInto(view.container.querySelector<HTMLInputElement>(".coach-plan-log input")!, "83,5");
    await click(button(view.container, "Save"));
    await settle();
    const logged = view.calls.find((c) => c.path.endsWith("/goals/g1/measure") && c.method === "POST")!;
    assert.equal(logged.body!.value, 83.5);
    assert.match(text(view.container), /Now 83\.5 kg/);
    await click(button(view.container, "All goals"));
    await settle();
    assert.equal(view.container.querySelector('nav [aria-current="page"]')!.textContent, "Plan");
  } finally { await view.unmount(); }
});

test("a goal with no measure shows no progress shell; the editor refuses baseline == target and clears a measure", async () => {
  const goals: CoachGoalDto[] = [
    { id: "g1", title: "Read more", status: "active", priority: 2 },
    { id: "g2", title: "Lift", status: "active", priority: 1, measure: { label: "Bench", unit: "kg", baseline: 40, target: 60 } },
  ];
  const view = await mount({ state: "complete", goals });
  try {
    await click([...view.container.querySelectorAll("nav a")].find((a) => text(a) === "Plan"));
    await settle();
    assert.equal(view.container.querySelectorAll('[role="progressbar"]').length, 0);
    await click(button(view.container, "All goals"));
    await settle();
    await click([...view.container.querySelectorAll("button")].find((b) => text(b).includes("Lift")));
    await click(view.container.querySelector('[data-entry="edit"]'));
    const to = [...view.container.querySelectorAll<HTMLInputElement>("input")].find((i) => i.value === "60")!;
    await typeInto(to, "40");
    await click(button(view.container, "Save"));
    assert.match(text(view.container.querySelector('[role="alert"]')!), /two different numbers/);
    assert.equal(view.calls.filter((c) => c.method === "PATCH").length, 0);
    await typeInto(to, "55,5");
    await click(button(view.container, "Save"));
    await settle();
    assert.deepEqual(view.calls.find((c) => c.method === "PATCH")!.body!.measure, { label: "Bench", unit: "kg", baseline: 40, target: 55.5 });
  } finally { await view.unmount(); }
});
