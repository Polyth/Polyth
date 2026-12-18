// Path, Week and the story mounted for real (React in happy-dom) against a fake transport:
// the goal header and chart with and without a forecast, no measured goal, several goals, the
// heatmap's states, the week list and its empty state, and the story (keyboard, accept once,
// discuss, change, the `week:<id>` intent). Routes and bodies are asserted.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { CoachGoalDto, CoachHomeDto, CoachMonthDayDto, CoachPathDto, CoachWeekCardDto, CoachWeekDto, CoachWeekListItemDto } from "../widgets/api.ts";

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
const { heatCells, chartModel, milestoneRows, tickStates } = await import("../widgets/pathModel.ts");
const { parseCoachIntent } = await import("../widgets/packageIntent.ts");

type Props = Record<string, unknown> & { children?: ReactNode };
const ui = {
  Button: ({ children, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", ...rest }, children),
  IconButton: ({ label, icon: _i, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", "aria-label": label, ...rest }),
  TextInput: (props: Props) => h("input", props),
  Textarea: ({ autoGrow: _a, minRows: _n, maxRows: _m, ...rest }: Props) => h("textarea", rest),
  Select: () => null,
  Menu: ({ children }: Props) => h("div", null, (children as unknown as (trigger: object) => ReactNode)({})),
};

const DAY = 86_400_000;
const goal = (id: string, title: string, extra: Partial<CoachGoalDto> = {}): CoachGoalDto => ({
  id, title, status: "active", priority: 3, targetAt: Date.UTC(2027, 1, 28), createdAt: 1, updatedAt: 1,
  measure: { label: "Pages", unit: "pages", baseline: 8, target: 20, current: 12, currentAt: 1 },
  ...extra,
} as CoachGoalDto);

const series = [8, 9, 10, 11, 12].map((value, i) => ({ at: Date.UTC(2026, 10, 27) + i * 7 * DAY, dateKey: new Date(Date.UTC(2026, 10, 27) + i * 7 * DAY).toISOString().slice(0, 10), value }));
const monthDays = (states: Record<number, CoachMonthDayDto["state"]>): CoachMonthDayDto[] => Array.from({ length: 31 }, (_, i) => {
  const day = i + 1;
  const key = `2026-12-${String(day).padStart(2, "0")}`;
  return { dateKey: key, weekday: new Date(Date.UTC(2026, 11, day)).getUTCDay(), due: 1, done: states[day] === "done" ? 1 : 0, state: states[day] ?? (day > 18 ? "future" : "done") };
});
const pathDto = (over: { goalId?: string; projection?: boolean; noGoal?: boolean } = {}): CoachPathDto => ({
  date: "2026-12-18",
  goal: over.noGoal ? null : {
    id: over.goalId ?? "g1", title: over.goalId === "g2" ? "Run 5K" : "Read 20 pages a day",
    measure: { label: "Pages", unit: "pages", baseline: 8, target: 20 }, current: 12, progressPct: 33, series,
    milestones: [{ pct: 25, reachedAt: 5, dateKey: "2026-12-09" }, { pct: 50, reachedAt: null, dateKey: null }, { pct: 75, reachedAt: null, dateKey: null }, { pct: 100, reachedAt: null, dateKey: null }],
    projection: over.projection === false
      ? { at: null, dateKey: null, reason: "too-few-entries" }
      : { at: Date.UTC(2027, 1, 3), dateKey: "2027-02-03", reason: null },
  },
  regularity: { last30: { pct: 80, planned: 30, practiced: 24 }, month: { pct: 86, planned: 18, practiced: 15 }, bestWeekday: 2 },
  month: { month: "2026-12", days: monthDays({ 3: "partial", 5: "rest", 8: "missed", 18: "open" }) },
  practices: [{ routineId: "r1", title: "Morning reading", days: [
    { dateKey: "2026-12-14", due: true, done: true, skipped: false }, { dateKey: "2026-12-15", due: true, done: true, skipped: false },
    { dateKey: "2026-12-16", due: true, done: true, skipped: false }, { dateKey: "2026-12-17", due: true, done: true, skipped: false },
    { dateKey: "2026-12-18", due: true, done: false, skipped: false }, { dateKey: "2026-12-19", due: false, done: false, skipped: false },
    { dateKey: "2026-12-20", due: false, done: false, skipped: false },
  ] }],
});

const daysCard = (states: string[]): CoachWeekCardDto => ({
  id: "days", practiceDays: states.filter((s) => s === "done").length, plannedDays: 5, phrase: "Third week in a row with four or more.",
  days: states.map((state, i) => ({ dateKey: `2026-12-${14 + i}`, weekday: (i + 1) % 7, due: 1, done: state === "done" ? 1 : 0, state: state as never })),
});
const proposal = (id: string, status = "pending") => ({ id, kind: "time" as const, routineId: "r1", summary: "Read before 9:00", reason: "You read 30% more in the morning.", status: status as never });
const weekDetail = (id: string, over: Partial<CoachWeekDto> = {}): CoachWeekDto => ({
  id, weekKey: "2026-W51", from: "2026-12-14", to: "2026-12-20", timeZone: "UTC", locale: "en", createdAt: Date.UTC(2026, 11, 20, 18, 0),
  cards: [
    daysCard(["done", "done", "partial", "done", "missed", "done", "rest"]),
    { id: "goal", goalId: "g1", title: "Read 20 pages a day", label: "Pages", unit: "pages", baseline: 8, target: 20, start: 10, end: 12, delta: 2, series },
    { id: "best", day: { dateKey: "2026-12-15", done: 2 }, practice: { routineId: "r1", title: "Morning reading", doneDays: 4 } },
    { id: "observation", kind: "morning", morningMinutes: 20, eveningMinutes: 12, records: 8, text: "You read more in the morning." },
    { id: "focus", proposals: [proposal("p1")] },
  ],
  ...over,
});
const listItem = (id: string, from: string, to: string, over: Partial<CoachWeekListItemDto> = {}): CoachWeekListItemDto => ({
  id, weekKey: id, from, to, createdAt: Date.UTC(2026, 11, 20, 18, 0), headline: { practiceDays: 4, plannedDays: 5 }, pendingProposals: 1, ...over,
});

interface Call { method: string; path: string; body?: Record<string, unknown> }
function fakeServer(options: { goals?: CoachGoalDto[]; path?: (goalId: string | null) => CoachPathDto; weeks?: CoachWeekListItemDto[]; details?: Record<string, CoachWeekDto>; acceptFails?: boolean } = {}) {
  const calls: Call[] = [];
  const goals = options.goals ?? [goal("g1", "Read 20 pages a day")];
  const home = (): CoachHomeDto => ({
    revision: 1, date: "2026-12-18",
    profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: "complete", updatedAt: 1 },
    today: { actions: [], total: 0, routines: [] },
    attention: { overdue: [], overdueTotal: 0, overloaded: false },
    upcoming: { items: [], total: 0 },
    activeGoals: goals, activeGoalTotal: goals.length, suggestionCount: 0, reviewDue: false,
  });
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    const [bare, query] = path.split("?");
    let m: RegExpMatchArray | null;
    if (bare === "/api/personal-coach/home") return home();
    if (bare === "/api/personal-coach/reminders") return { available: true, prefs: { enabled: true, taskLeadMinutes: null, quietHours: null }, settings: { weeklyReview: { enabled: true, day: 0, minuteOfDay: 1080 } } };
    if (bare === "/api/personal-coach/proposals") return { proposals: [] };
    if (bare === "/api/personal-coach/conversations") return { today: "2026-12-18", conversations: [] };
    if (bare === "/api/personal-coach/goals" && method === "GET") return { goals };
    if (bare === "/api/personal-coach/routines") return { routines: [{ id: "r1", title: "Morning reading", cadence: { kind: "daily" }, preferredMinuteOfDay: 510, minutes: 20 }] };
    if (bare === "/api/personal-coach/commitments") return { commitments: [] };
    if (bare === "/api/personal-coach/path") return (options.path ?? (() => pathDto()))(new URLSearchParams(query ?? "").get("goalId"));
    if (bare === "/api/personal-coach/weeks") return { weeks: options.weeks ?? [] };
    if ((m = bare!.match(/\/weeks\/([^/]+)\/accept$/))) {
      if (options.acceptFails) throw new Error("offline");
      return { id: m[1], acceptedAt: 9, accepted: ["p1"], skipped: [] };
    }
    if ((m = bare!.match(/\/weeks\/([^/]+)\/discuss$/))) return { sessionId: "chat-1", resumed: true };
    if ((m = bare!.match(/\/weeks\/([^/]+)$/))) return options.details?.[m[1]!] ?? weekDetail(m[1]!);
    return {};
  };
  const transport = {
    get: (p: string) => route("GET", p), post: (p: string, b?: unknown) => route("POST", p, b as Record<string, unknown>),
    put: (p: string, b?: unknown) => route("PUT", p, b as Record<string, unknown>), patch: (p: string, b?: unknown) => route("PATCH", p, b as Record<string, unknown>),
    delete: (p: string) => route("DELETE", p),
  };
  return { calls, transport };
}

const settle = async (rounds = 6) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
const text = (el: ParentNode) => (el as HTMLElement).textContent ?? "";
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const button = (c: ParentNode, label: string) => [...c.querySelectorAll("button")].find((b) => text(b).trim() === label) as HTMLButtonElement | undefined;
const key = (el: Element, name: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });

async function mount(options: Parameters<typeof fakeServer>[0] = {}, tab: "path" | "week" | null = "path") {
  const server = fakeServer(options);
  const opened: string[] = [];
  const api = createCoachJourneyApi(createCoachApi("p1", server.transport as never), "p1", server.transport as never);
  const client = createCoachClient({ api, openSession: async (id: string) => { opened.push(id); }, friendlyError: (a, c) => `${a}: ${(c as Error).message}` });
  let fire: (intent: string) => void = () => {};
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(h(CoachWorkspace as never, {
      api, client, ui, friendlyError: (a: string) => a, openSettings: () => {},
      subscribeIntent: (_id: string, handler: (e: { projectId: string; intent: string }) => void) => { fire = (intent) => handler({ projectId: "p1", intent }); return () => {}; },
    } as never));
  });
  await settle();
  const go = async (label: string) => { await click([...container.querySelectorAll("a.coach-word")].find((a) => text(a) === label)); await settle(); };
  if (tab === "path") await go("Path");
  if (tab === "week") await go("Week");
  return { ...server, opened, container, go, intent: async (i: string) => { await act(async () => { fire(i); }); await settle(); }, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

test("pure model: heatmap grid is Monday first; chart plots toward the target; milestones mark the next; ticks read the week", () => {
  const cells = heatCells(monthDays({}), "2026-12-18");
  assert.equal(cells.filter((c) => c.kind === "blank").length, 1, "1 December 2026 is a Tuesday");
  assert.equal(cells.filter((c) => c.kind === "day" && c.today).length, 1);
  const dto = pathDto();
  const chart = chartModel(dto.goal!, Date.UTC(2027, 1, 28))!;
  assert.ok(chart.projection && chart.end, "a projection is a segment to the target");
  assert.ok(chart.targetY < chart.baselineY, "the target is above the start for a rising goal");
  const down = pathDto().goal!;
  down.measure = { label: "Weight", baseline: 90, target: 80 }; down.series = series.map((p, i) => ({ ...p, value: 90 - i }));
  const model = chartModel(down, undefined)!;
  assert.ok(model.targetY < model.baselineY, "and above it for a falling goal too");
  assert.equal(chartModel({ ...dto.goal!, series: [] }, undefined), null);
  const rows = milestoneRows(dto.goal!);
  assert.deepEqual(rows.map((r) => [r.pct, r.value, r.reached, r.next]), [[25, 11, true, false], [50, 14, false, true], [75, 17, false, false], [100, 20, false, false]]);
  assert.deepEqual(tickStates(dto.practices[0]!.days), ["on", "on", "on", "on", "open", "off", "off"]);
  assert.deepEqual(parseCoachIntent("week:w9"), { kind: "week", weekId: "w9" });
  assert.deepEqual(parseCoachIntent("week"), { kind: "week" });
});

test("Path with a projection: goal head, chart with forecast, regularity, practices, milestones, then the plan", async () => {
  const view = await mount();
  try {
    const page = text(view.container);
    assert.match(page, /Goal · by .*28/);
    assert.match(page, /Read 20 pages a day/);
    assert.match(page, /12of 20 pages/);
    assert.match(page, /\+4 pages in 3 weeks/);
    assert.match(page, /4 weeks ahead of plan/);
    assert.ok(view.container.querySelector(".coach-path-chart .coach-path-proj"), "dotted projection line");
    assert.ok(view.container.querySelector(".coach-path-chart .coach-path-pt"));
    assert.match(page, /At this pace — 20 pages around .*3/);
    assert.match(page, /≈ .*3/);
    assert.ok(button(view.container, "Log a result"), "the existing log flow");
    assert.match(page, /Regularity · December/);
    assert.match(page, /86%of days with practice/);
    assert.match(page, /Your best day is Tuesday\./);
    const cells = [...view.container.querySelectorAll(".coach-heat-cell[data-state]")];
    assert.equal(cells.filter((c) => c.getAttribute("data-state") !== "blank").length, 31);
    for (const state of ["done", "partial", "missed", "rest", "future", "open"]) assert.ok(view.container.querySelector(`.coach-heat-cell[data-state="${state}"]`), state);
    assert.equal(view.container.querySelectorAll(".coach-heat-cell[data-today]").length, 1);
    assert.match(view.container.querySelector(".coach-heat-cell[data-today]")!.getAttribute("aria-label")!, /December 18: to do · today/);
    assert.match(page, /Practices · this week/);
    assert.match(page, /Morning reading4 of 5/);
    assert.match(page, /Every day · 08:30 · 20 min/);
    assert.equal(view.container.querySelectorAll(".coach-ticks i").length, 7);
    assert.match(page, /Milestones/);
    assert.equal(view.container.querySelector(".coach-mile[data-state='next']")?.textContent?.includes("14 pages — halfway"), true);
    assert.match(page, /2 to go/);
    assert.ok(page.indexOf("Milestones") < page.indexOf("Plan"), "the plan comes below");
    assert.equal(view.container.querySelectorAll(".coach-path-chip").length, 0, "one goal has no switcher");
    assert.ok(view.calls.some((c) => c.path === "/api/personal-coach/path"), "the path is read");
  } finally { await view.unmount(); }
});

test("Path without a projection says so; the dotted line is not drawn", async () => {
  const view = await mount({ path: () => pathDto({ projection: false }) });
  try {
    assert.match(text(view.container), /Not enough data for a forecast/);
    assert.equal(view.container.querySelector(".coach-path-proj"), null);
    assert.equal(view.container.querySelector(".coach-path-pt"), null);
    assert.ok(view.container.querySelector(".coach-path-line"));
  } finally { await view.unmount(); }
});

test("Path with no measured goal: no goal head, regularity and the plan remain", async () => {
  const view = await mount({ goals: [goal("g1", "Sleep better", { measure: undefined })], path: () => pathDto({ noGoal: true }) });
  try {
    assert.equal(view.container.querySelector(".coach-path-goal"), null);
    assert.equal(view.container.querySelector(".coach-path-chart"), null);
    assert.equal(view.container.querySelector(".coach-mile-list"), null);
    assert.match(text(view.container), /Regularity · December/);
    assert.match(text(view.container), /Sleep better/, "the plan lists it");
  } finally { await view.unmount(); }
});

test("Path with several goals: a switcher; choosing one asks the server for that goal", async () => {
  const view = await mount({ goals: [goal("g1", "Read 20 pages a day"), goal("g2", "Run 5K", { priority: 1 })], path: (id) => pathDto({ goalId: id ?? "g1" }) });
  try {
    const chips = [...view.container.querySelectorAll(".coach-path-chip")];
    assert.deepEqual(chips.map((c) => text(c)), ["Read 20 pages a day", "Run 5K"]);
    assert.equal(chips[0]!.getAttribute("aria-pressed"), "true");
    await click(chips[1]);
    await settle();
    assert.ok(view.calls.some((c) => c.path === "/api/personal-coach/path?goalId=g2"));
    assert.equal(view.container.querySelector(".coach-path-chip[aria-pressed='true']")?.textContent, "Run 5K");
    assert.match(view.container.querySelector(".coach-path-title")!.textContent!, /Run 5K/);
  } finally { await view.unmount(); }
});

test("Week tab: the newest week is the headline with View; earlier weeks are rows with 7 dots and a focus line", async () => {
  const view = await mount({
    weeks: [listItem("w3", "2026-12-14", "2026-12-20", { headline: { practiceDays: 4, plannedDays: 5, goal: { label: "Pages", unit: "pages", delta: 2 } } }), listItem("w2", "2026-12-07", "2026-12-13", { headline: { practiceDays: 5, plannedDays: 5 } }), listItem("w1", "2026-11-30", "2026-12-06")],
  }, "week");
  try {
    const page = text(view.container);
    assert.match(page, /Week .*14.*20.* · ready at/);
    assert.match(page, /4 of 5 days, \+2 pages/);
    assert.ok(button(view.container, "View"));
    assert.match(page, /Past weeks/);
    const rows = [...view.container.querySelectorAll(".coach-wk")];
    assert.equal(rows.length, 2);
    assert.match(text(rows[0]!), /5 of 5 days/);
    assert.equal(rows[0]!.querySelectorAll(".coach-wdot").length, 7);
    assert.match(text(rows[0]!), /Focus: Read before 9:00/);
  } finally { await view.unmount(); }
});

test("Week tab without any summary keeps the quiet empty line", async () => {
  const view = await mount({ weeks: [] }, "week");
  try {
    assert.match(text(view.container), /The first summary arrives on Sunday at 18:00/);
    assert.equal(button(view.container, "View"), undefined);
  } finally { await view.unmount(); }
});

test("Story: segments, keyboard navigation, the last card accepts once, discusses and changes; Esc closes", async () => {
  const view = await mount({ weeks: [listItem("w3", "2026-12-14", "2026-12-20")] }, "week");
  try {
    await click(button(view.container, "View"));
    await settle();
    const story = () => view.container.querySelector(".coach-story") as HTMLElement | null;
    assert.ok(story(), "the story opens");
    assert.equal(story()!.getAttribute("role"), "dialog");
    assert.equal(story()!.querySelectorAll(".coach-story-segs i").length, 5);
    assert.equal(text(story()!.querySelector(".coach-story-pos")!), "Card 1 of 5", "the card index is a polite live region");
    assert.equal(story()!.querySelector(".coach-story-pos")!.getAttribute("aria-live"), "polite");
    assert.match(text(story()!), /This week4 of 5days with practice/);
    assert.equal(story()!.querySelectorAll(".coach-wdots--lg .coach-wdot").length, 7);
    assert.match(text(story()!), /Third week in a row/);
    assert.equal(story()!.querySelectorAll(".coach-story-segs i[data-on]").length, 1);
    await key(story()!, "ArrowRight");
    assert.equal(text(story()!.querySelector(".coach-story-pos")!), "Card 2 of 5");
    assert.match(text(story()!), /Goal · Read 20 pages a day\+2 pages/);
    assert.equal(story()!.querySelectorAll(".coach-story-segs i[data-on]").length, 2);
    await key(story()!, "ArrowLeft");
    assert.match(text(story()!), /This week/);
    await key(story()!, "ArrowLeft");
    assert.equal(story()!.querySelectorAll(".coach-story-segs i[data-on]").length, 1, "back stops at the first card");
    await click(story()!.querySelector(".coach-story-tap--next"));
    assert.match(text(story()!), /Goal ·/);
    await key(story()!, "ArrowRight"); await key(story()!, "ArrowRight"); await key(story()!, "ArrowRight");
    assert.match(text(story()!), /Next weekRead before 9:00/);
    await key(story()!, "ArrowRight");
    assert.match(text(story()!), /Next week/, "forward stops at the last card");
    assert.ok(button(story()!, "Accept") && button(story()!, "Change") && button(story()!, "Discuss with the coach"));
    const accept = button(story()!, "Accept")!;
    await act(async () => { accept.click(); accept.click(); });
    await settle();
    assert.equal(view.calls.filter((c) => c.method === "POST" && c.path.endsWith("/weeks/w3/accept")).length, 1, "accept is sent once");
    assert.match(text(story()!), /Accepted: 1/);
    assert.equal(button(story()!, "Accept"), undefined, "no second accept");
    await click(button(story()!, "Discuss with the coach"));
    await settle();
    assert.ok(view.calls.some((c) => c.method === "POST" && c.path.endsWith("/weeks/w3/discuss")));
    assert.deepEqual(view.opened, ["chat-1"], "the conversation opens the way the page opens chats");
    assert.equal(story(), null, "and the story closes");
  } finally { await view.unmount(); }
});

test("Story: Change opens the proposals in Path; Esc and X close; accept failure says so and can retry", async () => {
  const view = await mount({ weeks: [listItem("w3", "2026-12-14", "2026-12-20")], acceptFails: true }, "week");
  try {
    const open = async () => { await click(button(view.container, "View")); await settle(); for (let i = 0; i < 4; i++) await key(view.container.querySelector(".coach-story")!, "ArrowRight"); };
    await open();
    await click(button(view.container, "Accept")); await settle();
    assert.match(text(view.container.querySelector(".coach-story")!), /Couldn't accept\. Try again\./);
    assert.ok(button(view.container, "Accept"), "still offered after a failure");
    await click(button(view.container, "Change")); await settle();
    assert.equal(view.container.querySelector(".coach-story"), null);
    assert.equal(view.container.querySelector("a.coach-word[aria-current='page']")?.textContent, "Path");
    await view.go("Week");
    await open();
    await key(view.container.querySelector(".coach-story")!, "Escape");
    assert.equal(view.container.querySelector(".coach-story"), null);
    await open();
    await click(view.container.querySelector(".coach-story-x"));
    assert.equal(view.container.querySelector(".coach-story"), null);
  } finally { await view.unmount(); }
});

test("A week intent with a weekId opens that story; a plain week intent shows the Week tab", async () => {
  const view = await mount({ weeks: [listItem("w3", "2026-12-14", "2026-12-20")] }, null);
  try {
    await view.intent("week");
    assert.equal(view.container.querySelector("a.coach-word[aria-current='page']")?.textContent, "Week");
    assert.equal(view.container.querySelector(".coach-story"), null);
    await view.intent("week:w3");
    assert.ok(view.container.querySelector(".coach-story"));
    assert.ok(view.calls.some((c) => c.path === "/api/personal-coach/weeks/w3"));
  } finally { await view.unmount(); }
});

test("Story: Tab stays inside the dialog (wraps from the last control to the first and back) and the dialog takes focus", async () => {
  const view = await mount({ weeks: [listItem("w3", "2026-12-14", "2026-12-20")] }, "week");
  try {
    await click(button(view.container, "View"));
    await settle();
    const story = view.container.querySelector(".coach-story") as HTMLElement;
    assert.equal(document.activeElement, story, "focus moves into the story");
    const tab = (shift: boolean) => act(async () => { story.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: shift, bubbles: true, cancelable: true })); });
    const close = story.querySelector(".coach-story-x") as HTMLElement;
    const next = story.querySelector(".coach-story-tap--next") as HTMLElement;
    next.focus();
    await tab(false);
    assert.equal(document.activeElement, close, "Tab on the last control returns to the first");
    await tab(true);
    assert.equal(document.activeElement, next, "Shift+Tab on the first control goes to the last");
  } finally { await view.unmount(); }
});
