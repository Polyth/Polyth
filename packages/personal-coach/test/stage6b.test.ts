// Stage 6b: evening list and day line, Monday–Sunday strip, mood radios, celebrations, units, Path words.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { en } from "../src/i18n/en.ts";
import type { CoachCommitmentDto, CoachHomeDto } from "../widgets/api.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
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

type Props = Record<string, unknown> & { children?: ReactNode };
type Entry = { id: string; label: string; kind?: string; checked?: boolean; disabled?: boolean; entries?: Entry[]; onSelect(): void };
const entryButtons = (entries: readonly (Entry | string)[]): ReactNode[] => entries.flatMap((entry) => {
  if (typeof entry === "string") return [];
  return [
    h("button", { key: entry.id, type: "button", "data-entry": entry.id, "aria-checked": entry.checked, disabled: entry.disabled, onClick: entry.onSelect }, entry.label),
    ...(entry.entries ? entryButtons(entry.entries) : []),
  ];
});
// Plain stand-ins for the host primitives; Menu lists its entries (and drill-ins) as buttons.
const ui = {
  Button: ({ children, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", ...rest }, children),
  IconButton: ({ label, icon: _i, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", "aria-label": label, ...rest }),
  TextInput: (props: Props) => h("input", props),
  Textarea: ({ autoGrow: _a, minRows: _n, maxRows: _m, ...rest }: Props) => h("textarea", rest),
  Select: ({ value, onChange, options, ariaLabel }: Props) => h("select", { value, "aria-label": ariaLabel, onChange: (e: { target: { value: string } }) => (onChange as (v: string) => void)(e.target.value) },
    (options as Array<{ value: string; label: string }>).map((o) => h("option", { key: o.value, value: o.value }, o.label))),
  Menu: ({ entries, children, renderContent }: Props) => h("div", null,
    (children as unknown as (trigger: object) => ReactNode)({}),
    renderContent ? (renderContent as (c: object) => ReactNode)({ close() {}, sheet: false }) : null,
    entryButtons(entries as Entry[])),
};


const NOW = Date.now();
const dayKey = new Date(NOW).toISOString().slice(0, 10);
const WEEK = (statuses: string[]) => statuses.map((status, i) => ({ dateKey: `2026-09-${String(4 + i).padStart(2, "0")}`, weekday: (5 + i) % 7, due: 1, done: status === "done" ? 1 : 0, status }));
const PROPOSAL = { id: "pp", type: "goal", payload: { title: "Read a book a month" }, status: "pending", createdAt: 1, updatedAt: 1 };

interface Call { method: string; path: string; body?: Record<string, unknown> }
type Opts = {
  open?: CoachCommitmentDto[]; done?: CoachCommitmentDto[]; routines?: CoachHomeDto["today"]["routines"];
  week?: unknown; checkIn?: unknown; suggestions?: number; goals?: CoachHomeDto["activeGoals"]; upcoming?: CoachCommitmentDto[];
  ring?: { done: number; due: number }; weekAhead?: unknown; reflection?: { text: string; at: number }; phrase?: { id: string; text: string } | null; cards?: unknown[];
};
function fakeServer(o: Opts = {}) {
  const calls: Call[] = [];
  const open = o.open ?? [];
  const done = o.done ?? [];
  const routines = o.routines ?? [];
  const goalsOf = () => o.goals ?? [{ id: "g1", title: "Ship it", status: "active", priority: 3 } as CoachHomeDto["activeGoals"][number]];
  const home = (): CoachHomeDto => { const goals = goalsOf(); return ({
    revision: 1, date: dayKey,
    profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: "complete", updatedAt: 1 },
    today: { actions: open, total: open.length + done.length, routines, done, count: { done: done.length, total: open.length + done.length + routines.length }, ...(o.reflection ? { reflection: o.reflection } : {}) },
    attention: { overdue: [], overdueTotal: 0, overloaded: false },
    upcoming: { items: o.upcoming ?? [], total: (o.upcoming ?? []).length },
    activeGoals: goals, activeGoalTotal: goals.length, suggestionCount: o.suggestions ?? 0, reviewDue: false,
    ...(o.week ? { week: o.week as never } : {}), ...(o.weekAhead ? { weekAhead: o.weekAhead as never } : {}), ...(o.ring ? { ring: o.ring } : {}), ...(o.phrase !== undefined ? { phrase: o.phrase } : {}), ...(o.cards ? { fromCoach: o.cards as never } : {}), ...(o.checkIn ? { checkIn: o.checkIn as never } : {}),
  }); };
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    const [bare] = path.split("?");
    if (bare === "/api/personal-coach/home") return home();
    if (bare === "/api/personal-coach/reflections/day") return { text: String(body!.text), at: NOW };
    if (bare === "/api/personal-coach/proposals") return { proposals: o.suggestions ? [PROPOSAL] : [] };
    if (bare === "/api/personal-coach/proposals/pp") return PROPOSAL;
    if (bare === "/api/personal-coach/goals") return { goals: [] };
    if (bare === "/api/personal-coach/routines") return { routines: [] };
    if (bare === "/api/personal-coach/conversations") return { today: dayKey, conversations: [{ sessionId: "s1", kind: "day", dayKey, title: "Today", updatedAt: 1, busy: false }] };
    if (bare === "/api/personal-coach/checkins") return { id: "c", energy: [1, 3, 4, 5][Number(body!.mood) - 1], focus: 1, kind: "mood", createdAt: NOW };
    if (bare === "/api/personal-coach/session") return { sessionId: "s1" };
    if (bare === "/api/personal-coach/results") return { result: { id: "res1", kind: body!.kind, itemId: body!.id, date: dayKey, outcome: body!.outcome, createdAt: 1, updatedAt: 1 }, reply: { headline: { kind: "first" } } };
    return { id: "x", title: "x", status: "done" };
  };
  const transport = {
    get: (p: string) => route("GET", p), post: (p: string, b?: unknown) => route("POST", p, b as Record<string, unknown>),
    put: (p: string, b?: unknown) => route("PUT", p, b as Record<string, unknown>), patch: (p: string, b?: unknown) => route("PATCH", p, b as Record<string, unknown>),
    delete: (p: string) => route("DELETE", p),
  };
  return { calls, transport };
}

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
async function mount(o: Opts = {}) {
  const server = fakeServer(o);
  const api = createCoachJourneyApi(createCoachApi("p1", server.transport as never), "p1", server.transport as never);
  const client = createCoachClient({ api, openSession: async () => {}, friendlyError: (a, c) => `${a}: ${(c as Error).message}` });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(h(CoachWorkspace as never, { api, client, ui, friendlyError: (a: string) => a, openSettings: () => {} } as never)); });
  await settle();
  return { ...server, client, container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const text = (el: ParentNode | null | undefined) => (el as HTMLElement | null)?.textContent ?? "";
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const button = (c: ParentNode, label: string | RegExp) => [...c.querySelectorAll("button")].find((b) => typeof label === "string" ? text(b) === label : label.test(text(b))) as HTMLButtonElement | undefined;
const task = (id: string, title: string, extra: Partial<CoachCommitmentDto> = {}): CoachCommitmentDto => ({ id, title, status: "open", plannedFor: NOW, ...extra });


const { unitFor, measureText } = await import("../widgets/units.ts");
const { weeksBetween, againstPlan } = await import("../widgets/PathScreen.tsx");
const { crossedMark, ringJustClosed, ringPhrase, markPhrase } = await import("../widgets/celebrate.ts");

test("units follow the plural rule of the language; unknown units stay as typed", () => {
  assert.equal(unitFor("сторінок", 1, "uk"), "сторінка");
  assert.equal(unitFor("сторінок", 2, "uk"), "сторінки");
  assert.equal(unitFor("сторінок", 5, "uk"), "сторінок");
  assert.equal(unitFor("сторінок", 21, "uk"), "сторінка");
  assert.equal(unitFor("pages", 1, "en"), "page");
  assert.equal(unitFor("pages", 14, "en"), "pages");
  assert.equal(unitFor("кг", 3, "uk"), "кг", "not guessed");
  assert.equal(unitFor("glass/glasses", 1, "en"), "glass");
  assert.equal(unitFor("склянка/склянки/склянок", 3, "uk"), "склянки");
  assert.equal(measureText(14, "сторінок", "uk"), "14 сторінок");
  assert.equal(measureText(2, "сторінок", "uk"), "2 сторінки");
  assert.equal(measureText(7), "7");
});

test("forecast against the plan: whole weeks, only from a week's gap", () => {
  assert.equal(weeksBetween("2026-12-18", "2027-01-08"), 3);
  assert.equal(weeksBetween("2026-12-18", "2026-12-19"), 1, "at least one week");
  assert.equal(againstPlan("2027-02-03", "2027-02-28"), "3 weeks ahead of plan.".replace("3 weeks", "4 weeks"));
  assert.equal(againstPlan("2027-03-10", "2027-02-28"), "1 week behind plan.");
  assert.equal(againstPlan("2027-03-01", "2027-02-28"), null, "a day apart is on plan");
});

test("celebration rules: a mark is crossed going up only; the ring closes only when done rises to due", () => {
  assert.equal(crossedMark(40, 55), 50);
  assert.equal(crossedMark(10, 80), 75, "the highest mark reached");
  assert.equal(crossedMark(55, 40), null);
  assert.equal(crossedMark(50, 50), null);
  assert.equal(crossedMark(90, 100), 100);
  assert.equal(ringJustClosed(null, { done: 3, due: 3 }), false, "an already closed day on open is not a celebration");
  assert.equal(ringJustClosed({ done: 2, due: 3 }, { done: 3, due: 3 }), true);
  assert.equal(ringJustClosed({ done: 3, due: 4 }, { done: 3, due: 3 }), false, "a smaller plan is not a closed ring");
  assert.equal(ringJustClosed({ done: 0, due: 0 }, { done: 0, due: 0 }), false);
  assert.equal(ringPhrase("2026-12-18"), ringPhrase("2026-12-18"));
  assert.ok(markPhrase(50).length > 0);
});

const EVENING = { id: "e1", kind: "evening", title: "Your day", body: "Done: Read. Left: Stretch.", at: NOW, actions: [{ id: "move-tomorrow", title: "Move to tomorrow", mode: "background" }],
  evening: { items: [{ title: "Morning reading", state: "done", detail: "22 pages, easy" }, { title: "Stretch", state: "left", detail: "planned 19:30" }], doneCount: 1, leftCount: 1 } };

test("evening card: items as a list (done with detail, left with their time), the offer, and the one-line field that saves", async () => {
  const view = await mount({ open: [task("a", "Read")], cards: [EVENING] });
  try {
    const items = [...view.container.querySelectorAll(".coach-evening-item")];
    assert.deepEqual(items.map((i) => i.getAttribute("data-state")), ["done", "left"]);
    assert.equal(text(items[0]!.querySelector(".coach-evening-detail")), "22 pages, easy");
    assert.equal(text(items[1]!.querySelector(".coach-evening-detail")), "planned 19:30");
    assert.equal(view.container.querySelector(".coach-from-card .coach-from-body"), null, "the body is not repeated beside the list");
    assert.match(text(view.container.querySelector(".coach-evening-offer")), /Move what is left to tomorrow\?/);
    const input = view.container.querySelector<HTMLInputElement>(".coach-dayline-input")!;
    assert.equal(input.value, "");
    assert.equal(button(view.container.querySelector(".coach-dayline")!, "Save"), undefined, "nothing typed, nothing to save");
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "  Read before work  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button(view.container.querySelector(".coach-dayline")!, "Save"));
    await settle();
    const post = view.calls.find((c) => c.path === "/api/personal-coach/reflections/day");
    assert.deepEqual(post?.body, { text: "Read before work" });
    assert.equal(view.container.querySelector<HTMLInputElement>(".coach-dayline-input")!.value, "Read before work");
    assert.equal(text(view.container.querySelector(".coach-dayline .coach-from-line")), "Saved");
  } finally { await view.unmount(); }
});

test("the saved line comes back from home.today.reflection; an old evening card without items keeps its body", async () => {
  const old = { ...EVENING, evening: undefined };
  const view = await mount({ open: [task("a", "Read")], cards: [old], reflection: { text: "A calm one", at: NOW } });
  try {
    assert.equal(view.container.querySelector<HTMLInputElement>(".coach-dayline-input")!.value, "A calm one");
    assert.equal(view.container.querySelector(".coach-evening"), null);
    assert.equal(text(view.container.querySelector(".coach-from-card .coach-from-body")), "Done: Read. Left: Stretch.");
  } finally { await view.unmount(); }
});

test("week strip: Monday to Sunday from home.weekAhead, later days a hairline ring, today marked", async () => {
  const ahead = ["done", "done", "partial", "open", "future", "future", "future"].map((status, i) => ({ dateKey: `2026-12-${String(14 + i)}`, weekday: (1 + i) % 7, due: 1, done: status === "done" ? 1 : 0, status }));
  const view = await mount({ open: [task("a", "Read")], week: WEEK(["done", "done", "done", "done", "done", "done", "open"]), weekAhead: ahead });
  try {
    const cells = [...view.container.querySelectorAll(".coach-today-week .coach-week-cell")];
    assert.deepEqual(cells.map((c) => c.getAttribute("data-status")), ahead.map((d) => d.status));
    assert.equal(view.container.querySelectorAll(".coach-today-week .coach-week-name").length, 7);
    assert.equal(text(view.container.querySelector(".coach-today-week .coach-week-name")), "Mon");
    assert.ok(cells[4]!.getAttribute("aria-label")!.length > 0);
  } finally { await view.unmount(); }
});

test("morning mood is a radio group: roving tab stop, arrows move focus, a press answers", async () => {
  const morning = { id: "m1", kind: "morning", title: "How are you today?", body: "", at: NOW, actions: [1, 2, 3, 4].map((n) => ({ id: `mood-${n}`, title: ["Low", "Okay", "Good", "Great"][n - 1], mode: "background" })) };
  const view = await mount({ open: [task("a", "Read")], cards: [morning] });
  try {
    const group = view.container.querySelector(".coach-moods")!;
    assert.equal(group.getAttribute("role"), "radiogroup");
    assert.equal(group.getAttribute("aria-label"), "How are you today?");
    const radios = [...group.querySelectorAll('[role="radio"]')] as HTMLElement[];
    assert.equal(radios.length, 4);
    assert.deepEqual(radios.map((r) => r.getAttribute("tabindex")), ["0", "-1", "-1", "-1"]);
    radios[0]!.focus();
    await act(async () => { radios[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    assert.equal(document.activeElement, radios[1]);
    await click(radios[2]);
    await settle();
    assert.ok(view.calls.some((c) => c.path.endsWith("/outreach/m1/action") && c.body?.actionId === "mood-3"));
  } finally { await view.unmount(); }
});

test("ring closing after a tick: the ring plays its completion (data-celebrate) and the coach says one line in the whisper slot; opening a closed day does not", async () => {
  const opts: Opts = { open: [task("a", "Read")], ring: { done: 1, due: 2 } };
  const view = await mount(opts);
  try {
    assert.equal(view.container.querySelector(".coach-ring[data-celebrate]"), null);
    opts.ring = { done: 2, due: 2 };
    await act(async () => { await view.client.refresh(); });
    await settle();
    const ring = view.container.querySelector(".coach-ring")!;
    assert.ok(ring.hasAttribute("data-celebrate"), "the state change is on the element, whatever the motion setting");
    const say = text(view.container.querySelector(".coach-whisper--celebrate .coach-whisper-text"));
    assert.ok([1, 2, 3].map((n) => en[`coach.celebrate.ring.${n}` as keyof typeof en] as string).includes(say), say);
    assert.equal(view.container.querySelector(".coach-whisper--celebrate")!.getAttribute("role"), "status");
  } finally { await view.unmount(); }
  const closed = await mount({ open: [task("a", "Read")], ring: { done: 2, due: 2 } });
  try {
    assert.equal(closed.container.querySelector(".coach-ring[data-celebrate]"), null);
    assert.equal(closed.container.querySelector(".coach-whisper--celebrate"), null);
  } finally { await closed.unmount(); }
});

test("a measure that crosses a milestone highlights it with a phrase", async () => {
  const goal = (current: number) => [{ id: "g1", title: "Read 20 pages", status: "active", priority: 3, measure: { baseline: 8, target: 20, current, unit: "pages" } }] as never;
  const opts: Opts = { open: [task("a", "Read")], goals: goal(12) };
  const view = await mount(opts);
  try {
    assert.equal(view.container.querySelector("[data-celebrate]"), null);
    opts.goals = goal(14);
    await act(async () => { await view.client.refresh(); });
    await settle();
    assert.ok(view.container.querySelector(".coach-goalbar [data-celebrate]"));
    assert.equal(text(view.container.querySelector(".coach-whisper--celebrate .coach-whisper-text")), en["coach.celebrate.milestone.50"]);
  } finally { await view.unmount(); }
});
