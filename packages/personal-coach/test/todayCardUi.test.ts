// Today's coach card, week strip, mood and Next-up card mounted for real (React in happy-dom).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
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
const MIN = 60_000;
const dayKey = new Date(NOW).toISOString().slice(0, 10);
const SOON = Math.floor((NOW + 30 * MIN) / MIN) * MIN;
const WEEK = (statuses: string[]) => statuses.map((status, i) => ({ dateKey: `2026-09-${String(4 + i).padStart(2, "0")}`, weekday: (5 + i) % 7, due: 1, done: status === "done" ? 1 : 0, status }));
const STEPS = [{ title: "Warm up", minutes: 3, cue: "Easy pace" }, { title: "Push-ups", sets: 3, reps: 8 }, { title: "Cool down", minutes: 2 }, { title: "Stretch", minutes: 5 }];
const PROPOSAL = { id: "pp", type: "goal", payload: { title: "Read a book a month" }, status: "pending", createdAt: 1, updatedAt: 1 };

interface Call { method: string; path: string; body?: Record<string, unknown> }
type Opts = {
  open?: CoachCommitmentDto[]; done?: CoachCommitmentDto[]; routines?: CoachHomeDto["today"]["routines"];
  week?: unknown; checkIn?: unknown; suggestions?: number; goals?: CoachHomeDto["activeGoals"]; upcoming?: CoachCommitmentDto[];
  ring?: { done: number; due: number }; phrase?: { id: string; text: string } | null; cards?: unknown[];
};
function fakeServer(o: Opts = {}) {
  const calls: Call[] = [];
  const open = o.open ?? [];
  const done = o.done ?? [];
  const routines = o.routines ?? [];
  const goals = o.goals ?? [{ id: "g1", title: "Ship it", status: "active", priority: 3 } as CoachHomeDto["activeGoals"][number]];
  const home = (): CoachHomeDto => ({
    revision: 1, date: dayKey,
    profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: "complete", updatedAt: 1 },
    today: { actions: open, total: open.length + done.length, routines, done, count: { done: done.length, total: open.length + done.length + routines.length } },
    attention: { overdue: [], overdueTotal: 0, overloaded: false },
    upcoming: { items: o.upcoming ?? [], total: (o.upcoming ?? []).length },
    activeGoals: goals, activeGoalTotal: goals.length, suggestionCount: o.suggestions ?? 0, reviewDue: false,
    ...(o.week ? { week: o.week as never } : {}), ...(o.ring ? { ring: o.ring } : {}), ...(o.phrase !== undefined ? { phrase: o.phrase } : {}), ...(o.cards ? { fromCoach: o.cards as never } : {}), ...(o.checkIn ? { checkIn: o.checkIn as never } : {}),
  });
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    const [bare] = path.split("?");
    if (bare === "/api/personal-coach/home") return home();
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
  return { ...server, container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const text = (el: ParentNode | null | undefined) => (el as HTMLElement | null)?.textContent ?? "";
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const button = (c: ParentNode, label: string | RegExp) => [...c.querySelectorAll("button")].find((b) => typeof label === "string" ? text(b) === label : label.test(text(b))) as HTMLButtonElement | undefined;
const line = (c: ParentNode) => text(c.querySelector(".coach-hero-phrase"));
const task = (id: string, title: string, extra: Partial<CoachCommitmentDto> = {}): CoachCommitmentDto => ({ id, title, status: "open", plannedFor: NOW, ...extra });

test("order: coach card, Next-up, suggestions, rest of the day (focal not repeated), Done fold, Upcoming fold", async () => {
  const view = await mount({
    open: [task("a", "Write the checklist", { dueAt: SOON }), task("b", "Call mom")],
    done: [task("d", "Easy run", { status: "done", completedAt: NOW })],
    upcoming: [task("u", "Next week thing", { plannedFor: NOW + 3 * 86_400_000 })],
    suggestions: 1, week: WEEK(["done", "done", "missed", "rest", "partial", "done", "open"]),
  });
  try {
    const kids = [...view.container.querySelector(".coach-today")!.children].map((c) => c.className.split(" ")[0]);
    assert.deepEqual(kids, ["coach-today-main", "coach-aside"]);
    const main = [...view.container.querySelector(".coach-today-main")!.children].map((c) => c.className.split(" ")[0]);
    assert.deepEqual(main.filter((c) => c !== "coach-goalline" && c !== "coach-today-week"), ["coach-hero", "coach-thread", "coach-today-proposals", "coach-day"]);
    assert.ok(view.container.querySelector(".coach-thread > .coach-next"), "Next is the last item of the thread");
    assert.ok(view.container.querySelector(".coach-today-proposals .coach-proposal-card"), "the suggestion is a compact card");
    const day = text(view.container.querySelector(".coach-day"));
    assert.doesNotMatch(day, /Write the checklist/);
    assert.match(day, /Call mom/);
    assert.ok(day.indexOf("Call mom") < day.indexOf("Done · 1"));
    assert.ok(day.indexOf("Done · 1") < day.indexOf("Upcoming"));
    assert.equal(view.container.querySelector(".coach-check-row, .coach-day-checkin"), null, "the old check-in row is gone");
  } finally { await view.unmount(); }
});

test("the coach line: timed focus, untimed focus, yesterday slipped, all done, nothing planned", async () => {
  let view = await mount({ open: [task("a", "Write the checklist", { dueAt: SOON })] });
  assert.match(line(view.container), /^Today's focus: Write the checklist at \S+/);
  assert.doesNotMatch(line(view.container), /Yesterday/);
  await view.unmount();
  view = await mount({ open: [task("a", "Read 20 pages")], week: WEEK(["done", "done", "done", "done", "done", "missed", "open"]) });
  assert.equal(line(view.container), "Today's focus: Read 20 pages. Yesterday slipped — let's not miss twice.");
  await view.unmount();
  view = await mount({ done: [task("d", "Easy run", { status: "done", completedAt: NOW })] });
  assert.equal(line(view.container), "Everything for today is done. Nice work.");
  await view.unmount();
  view = await mount({});
  assert.match(line(view.container), /^Nothing planned today\. Want to plan it together\?/);
  await view.unmount();
});

test("week strip: seven labelled cells with statuses; a miss is a dashed outline, not red", async () => {
  const view = await mount({ open: [task("a", "Read")], week: WEEK(["done", "partial", "missed", "rest", "done", "done", "open"]) });
  try {
    const cells = [...view.container.querySelectorAll(".coach-today-week .coach-week-cell")];
    assert.equal(cells.length, 7);
    assert.deepEqual(cells.map((c) => c.getAttribute("data-status")), ["done", "partial", "missed", "rest", "done", "done", "open"]);
    assert.equal(cells[2]!.getAttribute("aria-label"), "Sun: not done");
    assert.equal(view.container.querySelectorAll('.coach-today-week .coach-week-day[aria-current="date"]').length, 1);
    assert.deepEqual([...view.container.querySelectorAll(".coach-today-week .coach-week-name")].map(text).slice(0, 2), ["Fri", "Sat"]);
  } finally { await view.unmount(); }
});

test("a low mood turns the hero line into the easy version, which completes with variant easy", async () => {
  const view = await mount({
    open: [task("a", "Strength block", { dueAt: SOON, steps: STEPS, easy: { minutes: 5, summary: "Walk" } })],
    checkIn: { id: "c", energy: 1, focus: 1, kind: "mood", createdAt: NOW },
  });
  try {
    assert.equal(view.container.querySelector(".coach-mood-chip"), null, "the mood question lives in the morning moment, not here");
    assert.match(line(view.container), /^Low on energy\? Do the easy version — 5 min\. It still counts\./);
    await click(view.container.querySelector(".coach-hero-phrase button"));
    await settle();
    const complete = view.calls.find((c) => c.path.endsWith("/commitments/a/complete"))!;
    assert.equal(complete.body!.variant, "easy");
  } finally { await view.unmount(); }
});

test("Low without an easy version asks for the smallest step", async () => {
  const view = await mount({ open: [task("a", "Read")], checkIn: { id: "c", energy: 1, focus: 1, kind: "mood", createdAt: NOW } });
  try {
    assert.equal(line(view.container), "Low on energy? Do the smallest step and stop there.");
  } finally { await view.unmount(); }
});

test("hero: the ring carries done / due from home.ring, and the phrase replaces the existing line", async () => {
  const view = await mount({ open: [task("a", "Read")], ring: { done: 2, due: 5 }, phrase: { id: "p1", text: "Reading is already in. Two more and half the day is closed." } });
  try {
    const ring = view.container.querySelector(".coach-ring")!;
    assert.equal(ring.getAttribute("aria-label"), "2 of 5 done today");
    assert.equal(text(ring.querySelector(".coach-ring-label")), "2 / 5today");
    assert.ok(ring.querySelector(".coach-ring-fill"), "a partly done day draws an arc");
    assert.equal(line(view.container), "Reading is already in. Two more and half the day is closed.");
    assert.ok(view.container.querySelector(".coach-hero .coach-mark"), "the coach mark");
  } finally { await view.unmount(); }
  const none = await mount({ open: [task("a", "Read")], ring: { done: 0, due: 1 }, phrase: null });
  try {
    assert.match(line(none.container), /^Today's focus: Read/, "no phrase: the existing coach line");
    assert.equal(none.container.querySelector(".coach-ring-fill"), null, "an empty ring has no arc");
  } finally { await none.unmount(); }
});

test("goal line: baseline → current / target, a bar with ¼ ½ ¾ ticks, the meta line; a tap opens the Path", async () => {
  const goals = [{ id: "g1", title: "Read 20 pages a day", status: "active" as const, priority: 3 as const, measure: { label: "Pages", baseline: 8, target: 20, current: 12 } }];
  const view = await mount({ open: [task("a", "Read")], goals });
  try {
    const row = view.container.querySelector(".coach-goalline")!;
    assert.equal(text(row.querySelector(".coach-goalline-title")), "Read 20 pages a day");
    assert.equal(text(row.querySelector(".coach-goalline-vals")), "8 →12/ 20");
    assert.equal(row.querySelectorAll(".coach-goalbar u").length, 3);
    assert.equal(row.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow"), "33");
    assert.equal(text(row.querySelector(".coach-goalline-meta")), "+4 since the start · 2 to the ½ mark");
    await click(row);
    assert.equal(view.container.querySelector('nav [aria-current="page"]')!.textContent, "Path");
  } finally { await view.unmount(); }
});

test("moment cards: the morning question has four options that post their action; the evening summary leads with its filled action", async () => {
  const morning = { id: "m1", kind: "morning", title: "Good morning. How are you today?", body: "", at: NOW, actions: [1, 2, 3, 4].map((n) => ({ id: `mood-${n}`, title: ["Low", "Okay", "Good", "Great"][n - 1], mode: "background" })) };
  const evening = { id: "e1", kind: "evening", title: "Evening", body: "Done: Read. Left: Walk.", at: NOW, actions: [{ id: "move-tomorrow", title: "Move to tomorrow", mode: "background" }, { id: "dismiss", title: "No", mode: "background" }] };
  const view = await mount({ open: [task("a", "Read")], cards: [morning, evening] });
  try {
    const cards = [...view.container.querySelectorAll(".coach-thread > .coach-thread-item:not(.coach-dayline)")];
    assert.ok(view.container.querySelector(".coach-dayline"), "an evening card brings the one-line field");
    assert.deepEqual(cards.map((c) => c.getAttribute("data-kind") ?? "next"), ["morning", "evening", "next"]);
    assert.deepEqual([...cards[0]!.querySelectorAll(".coach-mood-chip")].map(text), ["Low", "Okay", "Good", "Great"]);
    assert.match(text(cards[0]!.querySelector(".coach-from-kicker")), /^Morning · /);
    assert.deepEqual([...cards[1]!.querySelectorAll(".coach-from-actions button")].map(text), ["Move to tomorrow", "No"]);
    await click(button(cards[0]!, "Good"));
    await settle();
    assert.ok(view.calls.some((c) => c.path.includes("/outreach/m1/action") && c.body!.actionId === "mood-3"));
  } finally { await view.unmount(); }
});

test("tabs: Today, Path and Week; Week is a quiet empty state with the weekly moment's time", async () => {
  const view = await mount({ open: [task("a", "Read")] });
  try {
    const nav = view.container.querySelector("nav")!;
    assert.deepEqual([...nav.querySelectorAll("a")].map(text), ["Today", "Path", "Week"]);
    await click([...nav.querySelectorAll("a")].find((a) => text(a) === "Week"));
    await settle();
    assert.match(text(view.container.querySelector(".coach-week-empty")), /^The first summary arrives (on Sunday at|weekly at) \d\d:\d\d$/);
    assert.equal(view.container.querySelector(".coach-composer"), null, "the composer belongs to Today");
  } finally { await view.unmount(); }
});

test("Next-up: kicker, meta, step chips, local checklist, Done / Easy / Later", async () => {
  const view = await mount({ open: [task("a", "Strength block", { dueAt: SOON, estimateMinutes: 20, steps: STEPS, easy: { minutes: 5, summary: "Walk" } }), task("b", "Call mom")] });
  try {
    const card = view.container.querySelector(".coach-next")!;
    assert.match(text(card.querySelector(".coach-next-kicker")), /^Next · .+ · 20 min$/);
    assert.equal(text(card.querySelector(".coach-next-meta")), "4 steps");
    assert.deepEqual([...card.querySelectorAll(".coach-next-chips li")].map(text), ["Warm up", "Push-ups", "Cool down", "+1"]);
    assert.equal(card.querySelector(".coach-next-steps"), null);
    await click(button(card, "Show steps"));
    const boxes = [...card.querySelectorAll<HTMLInputElement>('.coach-next-steps input[type="checkbox"]')];
    assert.equal(boxes.length, 4);
    assert.match(text(card.querySelector(".coach-next-steps")), /Easy pace/);
    await click(boxes[0]);
    assert.equal(card.querySelector<HTMLInputElement>('.coach-next-steps input')!.checked, true);
    assert.equal(view.calls.some((c) => c.path.endsWith("/complete")), false, "ticking a step is local");
    assert.equal(button(card, "Later"), undefined, "Later lives in the menu");
    assert.ok(card.querySelector('[data-entry="later"]'));
    await click(card.querySelector('[data-entry="tomorrow"]'));
    await settle();
    assert.ok(view.calls.some((c) => c.path.endsWith("/commitments/a/reschedule")));
    await click(button(view.container.querySelector(".coach-next")!, "Easy · 5 min"));
    await settle();
    assert.ok(view.container.querySelector(".coach-run"), "Easy starts the easy run instead of ticking");
    assert.equal(view.calls.some((c) => c.path.endsWith("/complete")), false);
  } finally { await view.unmount(); }
});

test("Next-up: a runnable practice starts a run; Done records the result and opens the finish screen", async () => {
  const routine = { routine: { id: "r1", title: "Morning run", cadence: { kind: "weekly" as const, days: [1, 3, 5] }, status: "active" as const, preferredMinuteOfDay: 6 * 60, minutes: 20, steps: STEPS, easy: { minutes: 5, summary: "Walk" } }, dateKey: dayKey };
  const view = await mount({ routines: [routine] });
  try {
    assert.equal(text(view.container.querySelector(".coach-next-title")), "Morning run");
    const card = view.container.querySelector(".coach-next")!;
    assert.ok(button(card, "Start") && button(card, "Easy · 5 min") && button(card, "Done"));
    await click(button(card, "Done"));
    await settle();
    const recorded = view.calls.find((c) => c.path.endsWith("/results"))!;
    assert.equal(recorded.method, "POST");
    assert.deepEqual({ kind: recorded.body!.kind, id: recorded.body!.id, outcome: recorded.body!.outcome }, { kind: "routine", id: "r1", outcome: "done" });
    assert.equal(view.calls.some((c) => c.path.endsWith("/routines/r1/done")), false, "the result route resolves the day, not a tick");
    assert.match(text(view.container.querySelector(".coach-run--finish")), /Done!/);
  } finally { await view.unmount(); }
  const second = await mount({ open: [task("a", "Read")] });
  try {
    const card = second.container.querySelector(".coach-next")!;
    assert.equal(button(card, "Start"), undefined, "nothing to run: Done is the filled button");
    await click(button(card, "Done"));
    await settle();
    assert.deepEqual(second.calls.find((c) => c.path.endsWith("/results"))!.body, { kind: "commitment", id: "a", date: dayKey, outcome: "done", activeSeconds: 0 });
  } finally { await second.unmount(); }
  const third = await mount({ open: [task("b", "Stretch", { easy: { minutes: 2, summary: "One stretch" } })] });
  try {
    await click(button(third.container.querySelector(".coach-next")!, "Easy · 2 min"));
    await settle();
    assert.equal(third.calls.find((c) => c.path.endsWith("/results"))!.body!.outcome, "easy");
  } finally { await third.unmount(); }
});

test("a legacy profile (no week, steps, easy or measure) renders without empty shells", async () => {
  const view = await mount({ open: [task("a", "Read 20 pages")] });
  try {
    assert.equal(view.container.querySelector(".coach-week"), null);
    assert.equal(view.container.querySelector(".coach-goalline"), null, "no goal line without a measure");
    assert.equal(view.container.querySelector(".coach-next-chips"), null);
    assert.equal(view.container.querySelector(".coach-next-meta"), null);
    assert.equal(button(view.container.querySelector(".coach-next")!, /^Easy/), undefined);
    assert.equal(text(view.container.querySelector(".coach-next-title")), "Read 20 pages");
    assert.equal(view.container.querySelectorAll(".coach-plan-bar").length, 0, "no progress bar without a measure");
  } finally { await view.unmount(); }
});

test("wide aside: the goal figure, regularity with the week strip and the next milestone sit beside the day", async () => {
  const goals = [{ id: "g1", title: "Lose weight", status: "active" as const, priority: 3 as const, measure: { label: "Weight", unit: "kg", baseline: 90, target: 80, current: 85 } }];
  const view = await mount({ open: [task("a", "Read")], goals, suggestions: 1, week: WEEK(["done", "done", "missed", "rest", "partial", "done", "open"]) });
  try {
    const aside = view.container.querySelector(".coach-aside")!;
    assert.match(text(aside.querySelector(".coach-aside-title")), /Lose weight/);
    assert.equal(text(aside.querySelector(".coach-aside-figure b")), "85");
    assert.equal(aside.querySelectorAll(".coach-week-cell").length, 7);
    assert.match(text(aside), /Next milestone.*2.5 kg to the ¾ mark|Next milestone.*to the/);
    assert.ok(view.container.querySelector(".coach-today-proposals"), "suggestions stay on Today");
  } finally { await view.unmount(); }
});

const entryIds = (c: ParentNode | null | undefined) => [...(c?.querySelectorAll("[data-entry]") ?? [])].map((b) => b.getAttribute("data-entry")!);

test("Next-up offers the same row menu its thread row gives the item (task and practice)", async () => {
  const view = await mount({ open: [task("a", "Strength block", { dueAt: SOON, steps: STEPS }), task("b", "Call mom")] });
  try {
    const card = view.container.querySelector(".coach-next")!;
    const row = view.container.querySelector('.coach-day-row[data-key="task:b"]')!; // the card takes the focal row out of the thread; a sibling task row has the menu the item would get
    assert.ok(button(card, "More options") ?? card.querySelector(".coach-next-more"), "a quiet ⋯ trigger");
    const wanted = entryIds(row);
    assert.ok(wanted.includes("pick-day") && wanted.includes("remind") && wanted.includes("edit") && wanted.includes("skip"));
    assert.deepEqual([...new Set(entryIds(card))].filter((id) => wanted.includes(id)), wanted, "every row entry, in the row's order");
    for (const id of ["later", "tomorrow", "week", "pick-day", "remind", "edit", "ask", "skip"]) assert.ok(entryIds(card).includes(id), id);
  } finally { await view.unmount(); }
  const routine = { routine: { id: "r1", title: "Morning run", cadence: { kind: "weekly" as const, days: [1, 3, 5] }, status: "active" as const, preferredMinuteOfDay: 6 * 60, minutes: 20, steps: STEPS }, dateKey: dayKey };
  const second = await mount({ routines: [routine] });
  try {
    const ids = entryIds(second.container.querySelector(".coach-next"));
    assert.ok(ids.includes("ask") && ids.includes("skip"));
    assert.ok(!ids.includes("later") && !ids.includes("edit"), "a practice has no task moves");
  } finally { await second.unmount(); }
});
