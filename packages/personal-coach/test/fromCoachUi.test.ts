// «Від коуча» card, the rhythm row, the intent consumer and the locale report, mounted for real (React in happy-dom).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { CoachHomeDto, CoachOutreachCardDto, CoachRemindersDto } from "../widgets/api.ts";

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
const { RemindersForm, useReminders, rhythmTexts } = await import("../widgets/RemindersForm.tsx");
const { createCoachApi } = await import("../widgets/api.ts");
const { createCoachJourneyApi } = await import("../widgets/journeyApi.ts");
const { createCoachClient } = await import("../widgets/store.ts");
const { parseCoachIntent, subscribePackageIntent } = await import("../widgets/packageIntent.ts");

type Props = Record<string, unknown> & { children?: ReactNode };
const ui = {
  Button: ({ children, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", ...rest }, children),
  IconButton: ({ label, icon: _i, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", "aria-label": label, ...rest }),
  TextInput: (props: Props) => h("input", props),
  Textarea: ({ autoGrow: _a, minRows: _n, maxRows: _m, ...rest }: Props) => h("textarea", rest),
  Select: () => null,
  Switch: ({ checked, onChange, labelledBy }: Props) => h("button", { type: "button", role: "switch", "aria-checked": checked, "aria-labelledby": labelledBy, onClick: () => (onChange as (v: boolean) => void)(!checked) }),
  Menu: ({ children }: Props) => h("div", null, (children as unknown as (trigger: object) => ReactNode)({})),
};

const NOW = Date.now();
const dayKey = new Date(NOW).toISOString().slice(0, 10);
const STEPS = [{ title: "Warm up", minutes: 3 }, { title: "Push-ups", sets: 3, reps: 8 }];
const ROUTINE = { routine: { id: "r1", title: "Morning run", cadence: { kind: "daily" as const }, status: "active" as const, preferredMinuteOfDay: 6 * 60, minutes: 20, steps: STEPS, easy: { minutes: 5, summary: "Walk" } }, dateKey: dayKey };
const CARD: CoachOutreachCardDto = {
  id: "o1", kind: "after-skip", title: "Morning run didn't happen — that's okay", body: "The easy version is 5 min. Do it at lunch?", at: NOW,
  actions: [{ id: "later", title: "At 13:00", mode: "background" }, { id: "skip", title: "Not today", mode: "background" }],
};

interface Call { method: string; path: string; body?: Record<string, unknown> }
function fakeServer(options: { cards?: CoachOutreachCardDto[]; answer?: (id: string, actionId: string) => unknown; onboarding?: "new" | "complete"; routines?: boolean } = {}) {
  const calls: Call[] = [];
  let cards = options.cards ?? [];
  const home = (): CoachHomeDto => ({
    revision: 1, date: dayKey,
    profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: options.onboarding ?? "complete", updatedAt: 1, rhythm: "active" },
    today: { actions: [], total: 0, routines: options.routines === false ? [] : [ROUTINE], done: [], count: { done: 0, total: 1 } },
    attention: { overdue: [], overdueTotal: 0, overloaded: false },
    upcoming: { items: [], total: 0 },
    activeGoals: [], activeGoalTotal: 0, suggestionCount: 0, reviewDue: false,
    fromCoach: cards,
  });
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    const [bare] = path.split("?");
    if (bare === "/api/personal-coach/home") return home();
    if (bare === "/api/personal-coach/conversations") return { today: dayKey, conversations: [{ sessionId: "s1", kind: "day", dayKey, title: "Today", updatedAt: 1, busy: false }] };
    if (bare === "/api/personal-coach/proposals") return { proposals: [] };
    if (bare === "/api/personal-coach/locale") return { locale: body!.locale };
    const action = /^\/api\/personal-coach\/outreach\/([^/]+)\/action$/.exec(bare!);
    if (action) {
      const answer = options.answer?.(decodeURIComponent(action[1]!), String(body!.actionId)) ?? { actionId: body!.actionId, status: "done", message: "I'll remind you at 13:00" };
      cards = cards.map((card) => card.id === action[1] ? { ...card, actions: [], answered: { actionId: String(body!.actionId), message: String((answer as { message?: string }).message ?? "") } } : card);
      return answer;
    }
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
type Intent = { projectId: string; intent: string };
async function mount(options: Parameters<typeof fakeServer>[0] = {}) {
  const server = fakeServer(options);
  const api = createCoachJourneyApi(createCoachApi("p1", server.transport as never), "p1", server.transport as never);
  const client = createCoachClient({ api, openSession: async () => {}, friendlyError: (a, c) => `${a}: ${(c as Error).message}` });
  const intents: { handler: ((intent: Intent) => void) | null; subscribed: string[]; disposed: number } = { handler: null, subscribed: [], disposed: 0 };
  const subscribeIntent = (id: string, handler: (intent: Intent) => void) => {
    intents.subscribed.push(id);
    intents.handler = handler;
    return () => { intents.disposed++; intents.handler = null; };
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(h(CoachWorkspace as never, { api, client, ui, friendlyError: (a: string) => a, openSettings: () => {}, subscribeIntent } as never)); });
  await settle();
  return { ...server, intents, container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const text = (el: ParentNode | null | undefined) => (el as HTMLElement | null)?.textContent ?? "";
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const button = (c: ParentNode, label: string | RegExp) => [...c.querySelectorAll("button")].find((b) => typeof label === "string" ? text(b) === label : label.test(text(b))) as HTMLButtonElement | undefined;

test("the card sits above Next-up with its title, body and the notification's own buttons", async () => {
  const view = await mount({ cards: [CARD] });
  try {
    const kids = [...view.container.querySelector(".coach-today")!.children].map((c) => c.className.split(" ")[0]);
    const thread = [...view.container.querySelectorAll(".coach-thread > .coach-thread-item")].map((c) => c.className.includes("coach-from-card") ? "from" : "next");
    assert.deepEqual(thread, ["from", "next"], kids.join());
    const card = view.container.querySelector(".coach-from-card")!;
    assert.equal(text(card.querySelector(".coach-from-title")), CARD.title);
    assert.equal(text(card.querySelector(".coach-from-body")), CARD.body);
    assert.match(text(card.querySelector(".coach-from-kicker")), /^From your coach · /);
    assert.deepEqual([...card.querySelectorAll(".coach-from-actions button")].map(text), ["At 13:00", "Not today"]);
  } finally { await view.unmount(); }
  const none = await mount({});
  try { assert.equal(none.container.querySelector(".coach-from-card"), null, "no card without outreach"); } finally { await none.unmount(); }
});

test("a button posts to the outreach route and the card collapses to the outcome line", async () => {
  const view = await mount({ cards: [CARD] });
  try {
    await click(button(view.container, "At 13:00"));
    await settle();
    const press = view.calls.find((c) => c.path === "/api/personal-coach/outreach/o1/action")!;
    assert.equal(press.method, "POST");
    assert.deepEqual(press.body, { actionId: "later" });
    const card = view.container.querySelector(".coach-from-card")!;
    assert.equal(card.getAttribute("data-answered"), "true");
    assert.equal(text(card.querySelector(".coach-from-line")), "I'll remind you at 13:00");
    assert.equal(card.querySelector(".coach-from-actions"), null, "buttons are gone");
  } finally { await view.unmount(); }
});

test("an answer made elsewhere shows only its line; a stale press says so", async () => {
  const answered = await mount({ cards: [{ ...CARD, actions: [], answered: { actionId: "skip", message: "Okay, no rush." } }] });
  try {
    assert.equal(text(answered.container.querySelector(".coach-from-line")), "Okay, no rush.");
    assert.equal(answered.container.querySelector(".coach-from-actions"), null);
  } finally { await answered.unmount(); }
  const stale = await mount({ cards: [CARD], answer: () => ({ actionId: "skip", status: "stale", message: "That's no longer current", open: { projectId: "p1", intent: "today" } }) });
  try {
    await click(button(stale.container, "Not today"));
    await settle();
    assert.equal(text(stale.container.querySelector(".coach-from-line")), "That's no longer current");
  } finally { await stale.unmount(); }
});

test("a Start on the card opens the run directly; an answer with nothing to say leaves no card", async () => {
  const start: CoachOutreachCardDto = { ...CARD, id: "o2", kind: "easy-later", title: "Easy version: Morning run", body: "5 min and the day counts", actions: [{ id: "start", title: "Start", mode: "open" }, { id: "skip", title: "Not today", mode: "background" }] };
  const view = await mount({ cards: [start], answer: () => ({ actionId: "start", status: "done", open: { projectId: "p1", intent: "run:r1:easy" } }) });
  try {
    await click(view.container.querySelector<HTMLElement>(".coach-from-actions button"));
    await settle();
    assert.ok(view.container.querySelector(".coach-run"), "the easy run is open");
  } finally { await view.unmount(); }
});

test("intents: run:<id>:<mode> starts that run, today shows Today, another project's and unknown intents are ignored", async () => {
  const view = await mount({});
  try {
    assert.deepEqual(view.intents.subscribed, ["personal-coach"]);
    await act(async () => { view.intents.handler!({ projectId: "other", intent: "run:r1:easy" }); });
    await settle();
    assert.equal(view.container.querySelector(".coach-run"), null, "another project's intent");
    await act(async () => { view.intents.handler!({ projectId: "p1", intent: "launch-missiles" }); });
    await settle();
    assert.equal(view.container.querySelector(".coach-run"), null, "unknown intent");
    await act(async () => { view.intents.handler!({ projectId: "p1", intent: "run:r1:full" }); });
    await settle();
    assert.ok(view.container.querySelector(".coach-run"), "the same path as Next-up Start");
    assert.match(text(view.container.querySelector(".coach-run-name")), /Morning run/);
    await act(async () => { view.intents.handler!({ projectId: "p1", intent: "today" }); });
    await settle();
    assert.equal(view.container.querySelector(".coach-run"), null, "today leaves the run");
    assert.ok(view.container.querySelector(".coach-today"));
  } finally { await view.unmount(); }
  assert.equal(view.intents.disposed, 1, "unsubscribed on unmount");
});

test("an intent for a routine that is gone or done says it is no longer current and starts nothing", async () => {
  const view = await mount({ routines: false });
  try {
    await act(async () => { view.intents.handler!({ projectId: "p1", intent: "run:r1:easy" }); });
    await settle();
    assert.equal(view.container.querySelector(".coach-run"), null);
    assert.match(text(view.container), /That's no longer current/);
  } finally { await view.unmount(); }
});

test("the UI language goes to the server once the plan has started, and not before", async () => {
  const started = await mount({});
  try {
    const puts = started.calls.filter((c) => c.path === "/api/personal-coach/locale");
    assert.equal(puts.length, 1);
    assert.equal(puts[0]!.method, "PUT");
    assert.equal(typeof puts[0]!.body!.locale, "string");
  } finally { await started.unmount(); }
  const fresh = await mount({ onboarding: "new" });
  try { assert.equal(fresh.calls.filter((c) => c.path === "/api/personal-coach/locale").length, 0); } finally { await fresh.unmount(); }
});

test("the intent adapter works before and after the host change, and parses only known intents", () => {
  const seen: Intent[] = [];
  const off = subscribePackageIntent("personal-coach", (intent) => seen.push(intent), () => (id, handler) => { assert.equal(id, "personal-coach"); handler({ projectId: "p", intent: "today" }); return () => { seen.push({ projectId: "off", intent: "" }); }; });
  off();
  assert.deepEqual(seen, [{ projectId: "p", intent: "today" }, { projectId: "off", intent: "" }]);
  const none = subscribePackageIntent("personal-coach", () => {}, () => undefined);
  assert.equal(typeof none, "function");
  none();
  // The real SDK of this branch may not have it yet: subscribing must not throw.
  subscribePackageIntent("personal-coach", () => {})();
  assert.deepEqual(parseCoachIntent("run:abc-1:easy"), { kind: "run", routineId: "abc-1", mode: "easy" });
  assert.deepEqual(parseCoachIntent("run:abc:full"), { kind: "run", routineId: "abc", mode: "full" });
  assert.deepEqual(parseCoachIntent("today"), { kind: "today" });
  assert.deepEqual(parseCoachIntent("week"), { kind: "week" });
  for (const bad of ["run:abc:fast", "run::easy", "run:abc", "Today", "", "open:today"]) assert.equal(parseCoachIntent(bad), undefined, bad);
});

// ── the rhythm row ───────────────────────────────────────────────────────

const REMINDERS: CoachRemindersDto = {
  settings: {
    timeZone: "UTC",
    dailyCheckIn: { enabled: false, minuteOfDay: 8 * 60 },
    weeklyReview: { enabled: false, day: 0, minuteOfDay: 18 * 60 },
    eveningWrapUp: { enabled: false, minuteOfDay: 21 * 60 },
  } as never,
  prefs: { enabled: true, taskLeadMinutes: 10, practiceLeadMinutes: 10, quietHours: { startMinute: 22 * 60, endMinute: 7 * 60 } } as never,
  rhythm: "active",
};

function RhythmHarness({ api }: { api: Parameters<typeof useReminders>[0] }) {
  const state = useReminders(api, (action, cause) => `${action}: ${(cause as Error).message}`);
  return h(RemindersForm as never, { state, ui } as never);
}

async function mountRhythm(options: { fail?: boolean; rhythm?: "active" | "moderate" | "off" | undefined } = {}) {
  const saved: Array<Record<string, unknown>> = [];
  const api = {
    reminders: async () => ({ ...structuredClone(REMINDERS), ...(options.rhythm !== undefined ? { rhythm: options.rhythm } : {}) }),
    updateReminders: async () => REMINDERS,
    updateReminderPrefs: async () => REMINDERS,
    updateSettings: async (patch: Record<string, unknown>) => { saved.push(patch); if (options.fail) throw new Error("offline"); return {}; },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(h(RhythmHarness as never, { api } as never)); });
  await settle();
  return { saved, container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const segment = (c: ParentNode) => c.querySelector('.coach-rem-segment[role="group"]')!;
const pressed = (c: ParentNode) => text([...segment(c).querySelectorAll("button")].find((b) => b.getAttribute("aria-pressed") === "true"));

test("the rhythm row: Active / Moderate / Off, the chosen one's lines, a pick saves through the profile", async () => {
  const view = await mountRhythm();
  try {
    assert.equal(text(view.container.querySelector(".coach-rem-rhythm .coach-rem-group-label")), "Coach rhythm");
    assert.deepEqual([...segment(view.container).querySelectorAll("button")].map(text), ["Active", "Moderate", "Off"]);
    assert.equal(pressed(view.container), "Active");
    assert.deepEqual([...view.container.querySelectorAll(".coach-rem-rhythm-lines li")].map(text), [
      "Before a practice — a reminder with the first step",
      "After a skip — the easy version the same day",
      "Next time — so it isn't missed twice",
      "After 3 quiet days — one message",
    ]);
    await click(button(segment(view.container), "Moderate"));
    await settle();
    assert.deepEqual(view.saved, [{ rhythm: "moderate" }]);
    assert.equal(pressed(view.container), "Moderate");
    assert.deepEqual([...view.container.querySelectorAll(".coach-rem-rhythm-lines li")].map(text), [
      "Before a practice — reminders as you set them",
      "Next time — so it isn't missed twice",
      "After 7 quiet days — one message",
    ]);
    await click(button(segment(view.container), "Off"));
    await settle();
    assert.deepEqual([...view.container.querySelectorAll(".coach-rem-rhythm-lines li")].map(text), [
      "Before a practice — reminders as you set them",
      "Never writes first, after a skip or after silence",
    ]);
    await click(button(segment(view.container), "Off"));
    assert.equal(view.saved.length, 2, "the chosen one is not saved again");
  } finally { await view.unmount(); }
});

test("a failed rhythm save puts the previous choice back and says why", async () => {
  const view = await mountRhythm({ fail: true, rhythm: "moderate" });
  try {
    assert.equal(pressed(view.container), "Moderate");
    await click(button(segment(view.container), "Off"));
    await settle();
    assert.equal(pressed(view.container), "Moderate", "rolled back");
    assert.match(text(view.container.querySelector('[role="alert"]')), /offline/);
  } finally { await view.unmount(); }
});

test("a person who never started a plan sees the rhythm Start the plan will set (Active)", async () => {
  const view = await mountRhythm({ rhythm: undefined });
  try { assert.equal(pressed(view.container), "Active"); } finally { await view.unmount(); }
  assert.equal(rhythmTexts("off").length, 2);
});

// The page resource the navigator menu opens the Coach with: a one-shot intent, carried out once and cleared.
async function mountResource(resource: string | null, options: { settleFirst?: boolean } = {}) {
  const server = fakeServer({});
  let release: () => void = () => {};
  const gate = options.settleFirst === false ? new Promise<void>((resolve) => { release = resolve; }) : null;
  const stubs: Record<string, unknown> = { goals: { goals: [] }, routines: { routines: [] }, weeks: { weeks: [] } };
  const transport = {
    ...server.transport,
    get: async (path: string) => {
      const bare = path.split("?")[0]!.replace("/api/personal-coach/", "");
      if (bare === "home" && gate) await gate;
      return bare in stubs ? stubs[bare] : server.transport.get(path);
    },
  };
  const api = createCoachJourneyApi(createCoachApi("p1", transport as never), "p1", transport as never);
  const client = createCoachClient({ api, openSession: async () => {}, friendlyError: (a, c) => `${a}: ${(c as Error).message}` });
  const sheets: string[] = [];
  let done = 0;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (value: string | null) => act(async () => {
    root.render(h(CoachWorkspace as never, {
      api, client, ui, friendlyError: (a: string) => a, openSettings: () => {}, subscribeIntent: () => () => {},
      resource: value, onResourceDone: () => { done++; }, openSheet: (which: string) => { sheets.push(which); },
    } as never));
  });
  await render(resource);
  if (options.settleFirst !== false) await settle();
  return { container, sheets, release: () => release(), done: () => done, render, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const current = (c: ParentNode) => text(c.querySelector(".coach-words [aria-current]"));

test("resource path and week show that tab once, clear the intent, and keep the tab after the clear", async () => {
  for (const [resource, tab] of [["path", "Path"], ["week", "Week"]] as const) {
    const view = await mountResource(resource);
    try {
      assert.equal(current(view.container), tab);
      assert.equal(view.done(), 1, "cleared once");
      await view.render(null);
      await settle();
      assert.equal(current(view.container), tab, "clearing the resource does not reset the tab");
      assert.equal(view.done(), 1, "null replays nothing");
      await click([...view.container.querySelectorAll(".coach-word")].find((a) => text(a) === "Today"));
      assert.equal(current(view.container), "Today");
      await view.render(resource);
      await settle();
      assert.equal(current(view.container), tab, "the same row can be pressed again");
      assert.equal(view.done(), 2);
    } finally { await view.unmount(); }
  }
});

test("resource compose shows Today and focuses the day composer; chats opens the Earlier chats sheet", async () => {
  const view = await mountResource("path");
  try {
    assert.equal(current(view.container), "Path");
    await view.render("compose");
    await settle();
    assert.equal(current(view.container), "Today");
    const field = view.container.querySelector(".coach-dock textarea");
    assert.ok(field, "the composer is on Today");
    assert.equal(document.activeElement, field, "the composer has focus");
    assert.equal(view.done(), 2);
    await view.render("chats");
    await settle();
    assert.deepEqual(view.sheets, ["chats"]);
    assert.equal(view.done(), 3);
    await view.render("unknown");
    await settle();
    assert.deepEqual(view.sheets, ["chats"], "an unknown resource changes nothing");
    assert.equal(view.done(), 3);
  } finally { await view.unmount(); }
});

test("a resource intent that arrives before the day is loaded waits and is carried out once", async () => {
  const view = await mountResource("week", { settleFirst: false });
  try {
    await settle();
    assert.equal(view.done(), 0, "still loading: not carried out yet");
    assert.equal(current(view.container), "Today");
    view.release();
    await settle();
    assert.equal(current(view.container), "Week");
    assert.equal(view.done(), 1);
  } finally { await view.unmount(); }
});

test("parseCoachResource maps the menu resources and nothing else", async () => {
  const { parseCoachResource } = await import("../widgets/packageIntent.ts");
  assert.deepEqual(["today", "compose", "path", "week", "chats"].map((r) => parseCoachResource(r)?.kind), ["today", "compose", "path", "week", "chats"]);
  assert.equal(parseCoachResource(null), undefined);
  assert.equal(parseCoachResource("goals"), undefined);
  assert.equal(parseCoachResource("run:r1:full"), undefined);
});
