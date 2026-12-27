// The reminders form, the calendars sheet body and the two links into the day,
// mounted for real (React in happy-dom) against small stateful fake APIs.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { CoachCalendarsDto, CoachRemindersDto } from "../widgets/api.ts";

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

// As in the app, where the host names the page's language: weekdays are short in it.
dom.document.documentElement.lang = "en";

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RemindersForm, useReminders } = await import("../widgets/RemindersForm.tsx");
const { CalendarsPanel } = await import("../widgets/CalendarsForm.tsx");
const { NavigatorToday, ChatToday } = await import("../widgets/CoachLinks.tsx");
const { createCoachScope } = await import("../widgets/coachScope.ts");

type Props = Record<string, unknown> & { children?: ReactNode };
const ui = {
  Button: ({ children, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", ...rest }, children),
  TextInput: (props: Props) => h("input", props),
  Switch: ({ checked, onChange, labelledBy }: Props) => h("button", {
    type: "button", role: "switch", "aria-checked": checked, "aria-labelledby": labelledBy,
    onClick: () => (onChange as (v: boolean) => void)(!checked),
  }),
};

const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await act(async () => { await Promise.resolve(); }); };
const text = (el: ParentNode) => (el as HTMLElement).textContent ?? "";
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
async function mountNode(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  await flush();
  return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

const REMINDERS: CoachRemindersDto = {
  settings: {
    dailyCheckIn: { enabled: true, minuteOfDay: 480 },
    weeklyReview: { enabled: false, day: 0, minuteOfDay: 1080 },
    eveningWrapUp: { enabled: false, minuteOfDay: 1260 },
    timeZone: "UTC",
  },
  prefs: { enabled: true, taskLeadMinutes: 10, quietHours: null },
};

function RemindersHarness({ api, projectName }: { api: Parameters<typeof useReminders>[0]; projectName?: string }) {
  const state = useReminders(api, (action, cause) => `${action}: ${(cause as Error).message}`);
  return h(RemindersForm as never, { state, ui, projectName } as never);
}

function remindersApi(options: { failSave?: boolean } = {}) {
  let server: CoachRemindersDto = structuredClone(REMINDERS);
  const calls: Array<Record<string, unknown>> = [];
  const api = {
    reminders: async () => structuredClone(server),
    updateReminders: async () => server,
    updateReminderPrefs: async (patch: Record<string, unknown>) => {
      calls.push(patch);
      if (options.failSave) throw new Error("offline");
      server = { ...server, prefs: { ...server.prefs!, ...patch } as never };
      return structuredClone(server);
    },
  };
  return { api, calls };
}

/** The button under the question: nothing at all, or again. */
const stop = (view: { container: HTMLElement }) => view.container.querySelector<HTMLElement>(".coach-rem-often > button")!;

test("reminders: writing nothing at all dims the rows, keeps their values, says so, and one press writes again", async () => {
  const { api, calls } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    const lead = () => [...view.container.querySelectorAll<HTMLElement>(".coach-rem-head")].find((b) => text(b).startsWith("Before a task"))!;
    assert.equal(text(stop(view)), "Don't write at all");
    assert.equal(lead().getAttribute("aria-describedby"), null);
    await click(stop(view));
    await flush();
    assert.deepEqual(calls, [{ enabled: false }]);
    assert.equal(view.container.querySelector(".coach-rem")!.getAttribute("data-on"), "false");
    assert.match(text(lead()), /10 min/, "the value is remembered while off");
    const says = document.getElementById(lead().getAttribute("aria-describedby")!)!;
    assert.equal(text(says), "The coach sends nothing right now.");
    for (const head of view.container.querySelectorAll(".coach-rem-head")) assert.equal(head.getAttribute("aria-describedby"), says.id);
    assert.equal(text(stop(view)), "Write again");
    await click(stop(view));
    await flush();
    assert.deepEqual(calls.at(-1), { enabled: true });
  } finally { await view.unmount(); }
});

test("reminders: a failed save puts everything back and says why", async () => {
  const { api, calls } = remindersApi({ failSave: true });
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    await click(stop(view));
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(text(stop(view)), "Don't write at all", "back where it was");
    assert.match(text(view.container.querySelector('[role="alert"]')!), /Save reminder settings: offline/);
  } finally { await view.unmount(); }
});

const OFFER: CoachCalendarsDto = {
  available: [
    { sourceId: "google", label: "Google Calendar", accounts: [{ id: "a1", label: "Work" }, { id: "a2", label: "Home" }] },
    { sourceId: "other", label: "Other source", accounts: [] },
  ],
  selected: [{ sourceId: "google", accountId: "a1" }],
};

test("calendars: switching an account on sends the whole selection, a failed save rolls back, Connect opens the provider", async () => {
  let fail = false;
  const puts: unknown[] = [];
  const opened: string[] = [];
  let saved = 0;
  const api = {
    calendars: async () => structuredClone(OFFER),
    calendarEvents: async () => ({ day: "2026-12-12", timeZone: "UTC", events: [], unavailable: [], complete: true }),
    selectCalendars: async (selected: unknown[]) => {
      puts.push(selected);
      if (fail) throw new Error("offline");
      return { ...OFFER, selected } as CoachCalendarsDto;
    },
  };
  const view = await mountNode(h(CalendarsPanel as never, {
    api, ui, day: "2026-12-12", friendlyError: (a: string) => a, onSaved: () => { saved++; }, openProvider: (id: string) => opened.push(id),
  } as never));
  try {
    const box = (name: string) => [...view.container.querySelectorAll<HTMLElement>('[role="switch"]')]
      .find((b) => text(document.getElementById(b.getAttribute("aria-labelledby")!)!) === name)!;
    assert.equal(box("Work").getAttribute("aria-checked"), "true");
    assert.equal(box("Home").getAttribute("aria-checked"), "false");
    await click(box("Home"));
    await flush();
    assert.deepEqual(puts[0], [{ sourceId: "google", accountId: "a1" }, { sourceId: "google", accountId: "a2" }]);
    assert.equal(box("Home").getAttribute("aria-checked"), "true");
    assert.equal(saved, 1, "the day is told to re-read its events");
    fail = true;
    await click(box("Work"));
    await flush();
    assert.equal(box("Work").getAttribute("aria-checked"), "true", "rolled back");
    assert.equal(saved, 1);
    assert.ok(view.container.querySelector('[role="alert"]'));
    await click([...view.container.querySelectorAll("button")].find((b) => text(b) === "Connect"));
    assert.deepEqual(opened, ["other"]);
    fail = false;
    await click(box("Show today’s events"));
    await flush();
    assert.deepEqual(puts.at(-1), [], "all of them at once");
    await click(box("Show today’s events"));
    await flush();
    assert.equal((puts.at(-1) as unknown[]).length, 2, "and the same ones back");
  } finally { await view.unmount(); }
});

const NavigatorRow = ({ label, current, surface, onClick }: Record<string, unknown>) =>
  h("button", { type: "button", "aria-current": current ? "page" : undefined, "data-surface": surface, onClick } as never, label as string);

function fakeScope(coach: string[], count = { done: 2, total: 6 }) {
  const calls: string[] = [];
  const api = { home: async () => ({ today: { count } }) };
  const scope = createCoachScope({
    makeApi: () => api as never,
    openSession: async () => {},
    friendlyError: (a) => a,
    isCoachProject: (id) => id !== null && id !== undefined && coach.includes(id),
  });
  return { scope, calls };
}

test("the navigator menu appears only under a Coach project and opens each place", async () => {
  const { scope } = fakeScope(["life"]);
  const opened: unknown[][] = [];
  const navigation = { openPage: (...args: unknown[]) => { opened.push(args); }, setActiveView: () => {} };
  const menu = (context: object) => h(NavigatorToday as never, { scope, navigation, ui: { components: { NavigatorRow } }, context } as never);
  try {
    const other = await mountNode(menu({ projectId: "work" }));
    assert.equal(other.container.innerHTML, "");
    await other.unmount();
    const searching = await mountNode(menu({ projectId: "life", query: "x" }));
    assert.equal(searching.container.innerHTML, "", "not while the navigator is filtering");
    await searching.unmount();
    const navigated: number[] = [];
    const mine = await mountNode(menu({ projectId: "life", surface: "phone", onNavigate: () => navigated.push(opened.length) }));
    try {
      const rows = [...mine.container.querySelectorAll<HTMLElement>("nav > button")];
      assert.deepEqual(rows.map(text), ["Conversation", "Path", "About me", "Chats"]);
      assert.ok(rows.every((row) => row.dataset.surface === "phone"), "the row is told where it stands");
      assert.equal(mine.container.querySelector("nav")!.getAttribute("aria-label"), "Coach");
      for (const row of rows) await click(row);
      assert.deepEqual(opened.map((args) => args[0]), Array(4).fill("personal-coach.home"));
      assert.deepEqual(opened.map((args) => args[1]), ["today", "path", "about", "chats"]);
      assert.ok(opened.every((args) => (args[2] as { projectId: string }).projectId === "life"));
      assert.deepEqual(navigated, [1, 2, 3, 4], "onNavigate runs after each openPage");
      const current = () => rows.filter((row) => row.hasAttribute("aria-current")).map(text);
      assert.deepEqual(current(), [], "the page is closed");
      const { place } = scope.entry("life");
      await act(async () => { place.set("path"); });
      assert.deepEqual(current(), ["Path"]);
      await act(async () => { place.set("chats"); });
      assert.deepEqual(current(), ["Chats"], "one section at a time");
      await act(async () => { place.set(null); });
      assert.deepEqual(current(), []);
    } finally { await mine.unmount(); }
  } finally { scope.dispose(); }
});

test("folded, a Coach project's row says how much of the day is done, and nothing on an empty day", async () => {
  const folded = (count: { done: number; total: number }, projectId = "life") => {
    const { scope } = fakeScope(["life"], count);
    return { scope, node: h(NavigatorToday as never, { scope, navigation: {}, ui: { components: {} }, context: { projectId, folded: true } } as never) };
  };
  const cases: Array<[ReturnType<typeof folded>, string]> = [
    [folded({ done: 1, total: 3 }), "1 of 3"],
    [folded({ done: 0, total: 0 }), ""],
    [folded({ done: 1, total: 3 }, "work"), ""],
  ];
  for (const [{ scope, node }, said] of cases) {
    const view = await mountNode(node);
    try {
      assert.equal(text(view.container), said);
      assert.equal(view.container.querySelector("nav, button"), null, "the summary sits inside a button on the phone");
      if (said) assert.equal(view.container.querySelector('[role="img"]')!.getAttribute("aria-label"), "Today · 1 of 3");
    } finally { await view.unmount(); scope.dispose(); }
  }
});

test("the line above a chat's composer appears only for a chat of a Coach project", async () => {
  const { scope } = fakeScope(["life"]);
  const host = (projectId: string | undefined) => ({
    sessions: { subscribe: () => () => {}, get: () => (projectId ? { projectId } : undefined) },
    navigation: { openPage: () => {}, setActiveView: () => {} },
  });
  try {
    const plain = await mountNode(h(ChatToday as never, { scope, host: host("work"), sessionId: "s1" } as never));
    assert.equal(plain.container.querySelector(".coach-link"), null);
    await plain.unmount();
    const unknown = await mountNode(h(ChatToday as never, { scope, host: host(undefined), sessionId: "s1" } as never));
    assert.equal(unknown.container.querySelector(".coach-link"), null);
    await unknown.unmount();
    const mine = await mountNode(h(ChatToday as never, { scope, host: host("life"), sessionId: "s1" } as never));
    try {
      const link = mine.container.querySelector<HTMLElement>(".coach-link")!;
      assert.equal(link.tagName, "BUTTON", "the whole line is one button");
      assert.equal(link.getAttribute("data-variant"), "chat");
      assert.ok(link.querySelector("svg"), "check glyph");
      assert.equal(text(link), "Today · 2 of 6");
    } finally { await mine.unmount(); }
  } finally { scope.dispose(); }
});

test("the link carries the root class, so it must not inherit the root's size containment (a chip of width 0 in a chat header)", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../widgets/sheets.css", import.meta.url), "utf8");
  assert.match(css, /\.personal-coach-root\.coach-link \{ container-type: normal;/);
});

const typeInto = (input: HTMLInputElement, value: string) => {
  const proto = Object.getPrototypeOf(input) as object;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const heads = (view: { container: HTMLElement }) => [...view.container.querySelectorAll<HTMLElement>(".coach-rem-head")];
const headOf = (view: { container: HTMLElement }, label: string) => heads(view).find((b) => text(b.querySelector(".coach-rem-label")!) === label)!;
/** The switch that sits beside a row's head button. */
const switchOf = (view: { container: HTMLElement }, label: string) => headOf(view, label).closest(".coach-rem-row")!.querySelector<HTMLElement>('[role="switch"]')!;
const chipTexts = (view: { container: HTMLElement }) => [...view.container.querySelectorAll('[role="radio"]')].map(text);

test("reminders: first how often, then the hours, the quiet ones last; plain rows without icons or explanations", async () => {
  const { api } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    const form = view.container.querySelector(".coach-rem")!;
    assert.ok(form.firstElementChild!.classList.contains("coach-rem-often"));
    assert.deepEqual([...form.querySelectorAll(".coach-rem-row .coach-rem-label")].map(text),
      ["Morning plan", "Evening wrap-up", "Weekly review", "Before a practice", "Before a task", "Quiet hours"]);
    assert.deepEqual(heads(view).map((head) => head.childElementCount), [2, 2, 2, 2, 2, 2], "the name and its hour, nothing else");
    assert.equal(form.querySelector("svg"), null);
    assert.doesNotMatch(text(form), /model|fixed text/i);
    await click(headOf(view, "Quiet hours"));
    assert.match(text(form), /I remind you of tasks when they end, of practices on time/);
  } finally { await view.unmount(); }
});

test("reminders: every row has its own switch beside the head button, never inside it, named by the row title", async () => {
  const { api } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    for (const head of heads(view)) {
      const row = head.closest(".coach-rem-row")!;
      const sw = row.querySelector<HTMLElement>('[role="switch"]')!;
      assert.ok(sw, "a switch per row");
      assert.equal(head.contains(sw), false, "the switch is a sibling of the button");
      assert.equal(sw.parentElement, head.parentElement);
      assert.equal(text(document.getElementById(sw.getAttribute("aria-labelledby")!)!), text(head.querySelector(".coach-rem-label")!));
      assert.ok(head.getAttribute("aria-controls"));
      assert.equal(head.getAttribute("aria-expanded"), "false");
    }
  } finally { await view.unmount(); }
});

test("reminders: a lead row's switch saves null and brings back the last value; Practices falls back to 10 minutes", async () => {
  const { api, calls } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    assert.match(text(headOf(view, "Before a task")), /10 min/);
    await click(switchOf(view, "Before a task"));
    await flush();
    assert.deepEqual(calls.at(-1), { taskLeadMinutes: null });
    assert.equal(switchOf(view, "Before a task").getAttribute("aria-checked"), "false");
    assert.match(text(headOf(view, "Before a task")), /10 min/, "what the switch brings back stays in sight");
    await click(switchOf(view, "Before a task"));
    await flush();
    assert.deepEqual(calls.at(-1), { taskLeadMinutes: 10 }, "the value the form last saw");
    await click(headOf(view, "Before a task"));
    await click([...view.container.querySelectorAll('[role="radio"]')].find((b) => text(b) === "30 min"));
    await flush();
    await click(switchOf(view, "Before a task"));
    await click(switchOf(view, "Before a task"));
    await flush();
    assert.deepEqual(calls.slice(-3).map((c) => c.taskLeadMinutes), [30, null, 30]);
    assert.equal(headOf(view, "Before a practice").closest(".coach-rem-row")!.getAttribute("data-row-off"), "true");
    await click(switchOf(view, "Before a practice"));
    await flush();
    assert.deepEqual(calls.at(-1), { practiceLeadMinutes: 10 }, "no value seen yet: 10");
  } finally { await view.unmount(); }
});

test("reminders: Practices chips are one radio line without an Off chip; a pick saves, a failed save rolls back", async () => {
  const { api, calls } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    assert.equal(switchOf(view, "Before a practice").getAttribute("aria-checked"), "false");
    await click(headOf(view, "Before a practice"));
    assert.deepEqual(chipTexts(view), ["At the time", "5 min", "10 min", "15 min", "30 min", "1 h"]);
    assert.equal(view.container.querySelectorAll(".coach-rem-chips").length, 1, "one line");
    await click([...view.container.querySelectorAll('[role="radio"]')].find((b) => text(b) === "15 min"));
    await flush();
    assert.deepEqual(calls, [{ practiceLeadMinutes: 15 }]);
    assert.match(text(headOf(view, "Before a practice")), /15 min/);
    assert.equal(text(view.container.querySelector('[role="radio"][aria-checked="true"]')!), "15 min");
  } finally { await view.unmount(); }
  const failing = remindersApi({ failSave: true });
  const second = await mountNode(h(RemindersHarness as never, { api: failing.api } as never));
  try {
    await click(headOf(second, "Before a practice"));
    await click([...second.container.querySelectorAll('[role="radio"]')].find((b) => text(b) === "At the time"));
    await flush();
    assert.equal(switchOf(second, "Before a practice").getAttribute("aria-checked"), "false", "rolled back");
    assert.match(text(second.container.querySelector('[role="alert"]')!), /Save reminder settings: offline/);
  } finally { await second.unmount(); }
});

test("reminders: Tasks chips reach 2 h, a pick saves", async () => {
  const { api, calls } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    await click(headOf(view, "Before a task"));
    assert.deepEqual(chipTexts(view), ["At the time", "5 min", "10 min", "15 min", "30 min", "1 h", "2 h"]);
    await click([...view.container.querySelectorAll('[role="radio"]')].find((b) => text(b) === "2 h"));
    await flush();
    assert.deepEqual(calls, [{ taskLeadMinutes: 120 }]);
  } finally { await view.unmount(); }
});

test("reminders: the previews follow what the server builds, and a moment previews its own text", async () => {
  const { practiceNoticeText } = await import("../src/practiceNotices.ts");
  const { taskNoticeBody } = await import("../src/taskReminders.ts");
  const { taskPreviewBody } = await import("../widgets/RemindersForm.tsx");
  for (const name of ["Life", " Life ", "Coach", " coach ", "", undefined]) {
    assert.equal(taskPreviewBody(name), taskNoticeBody(name), `the preview follows the server for ${JSON.stringify(name)}`);
  }
  const real = practiceNoticeText({ id: "r", title: "Neck stretch", minutes: 10, preferredMinuteOfDay: 450, steps: [{ title: "Roll your shoulders" }] } as never);
  const { api } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api, projectName: "Life" } as never));
  try {
    await click(headOf(view, "Before a task"));
    let notice = view.container.querySelector(".coach-rem-example")!;
    assert.equal(text(notice.querySelector("b")!), "Call the dentist");
    assert.equal(text(notice.lastElementChild!), "Coach · Life");
    assert.match(text(notice), /^Example: /);
    await click(headOf(view, "Before a task"));
    await click(headOf(view, "Before a practice"));
    notice = view.container.querySelector(".coach-rem-example")!;
    assert.equal(text(notice.querySelector("b")!), "Neck stretch");
    assert.equal(text(notice.lastElementChild!), real.body, "same parts, same order as practiceNoticeText");
    await click(headOf(view, "Before a practice"));
    await click(headOf(view, "Morning plan"));
    notice = view.container.querySelector(".coach-rem-example")!;
    assert.equal(text(notice.querySelector("b")!), "Good morning");
    assert.equal(text(notice.lastElementChild!), "How are you today?", "the morning moment's own question, as the server sends it");
  } finally { await view.unmount(); }
});

test("reminders: morning and evening switches flip enabled and keep the minute; the time input saves the minute", async () => {
  const saved: Array<Record<string, unknown>> = [];
  const state = { data: structuredClone(REMINDERS), failed: false, problem: "", reload() {}, savePrefs() {}, saveSchedule: (patch: Record<string, unknown>) => { saved.push(patch); } };
  const view = await mountNode(h(RemindersForm as never, { state, ui } as never));
  try {
    await click(switchOf(view, "Morning plan"));
    assert.deepEqual(saved.pop(), { dailyCheckIn: false, dailyMinuteOfDay: 480 });
    await click(switchOf(view, "Evening wrap-up"));
    assert.deepEqual(saved.pop(), { eveningWrapUp: true, eveningMinuteOfDay: 1260 });
    await click(headOf(view, "Morning plan"));
    assert.match(text(view.container.querySelector(".coach-rem-time")!), /^At/);
    const input = view.container.querySelector<HTMLInputElement>(".coach-rem-time input")!;
    assert.equal(input.value, "08:00");
    await act(async () => {
      typeInto(input!, "09:15");
    });
    assert.deepEqual(saved.pop(), { dailyCheckIn: true, dailyMinuteOfDay: 555 });
    await click(headOf(view, "Morning plan"));
    await click(headOf(view, "Evening wrap-up"));
    await act(async () => { typeInto(view.container.querySelector<HTMLInputElement>(".coach-rem-time input")!, "19:45"); });
    assert.deepEqual(saved.pop(), { eveningWrapUp: true, eveningMinuteOfDay: 1185 }, "an hour set on a row that is off switches it on");
  } finally { await view.unmount(); }
});

test("reminders: the weekly row has a switch, seven day chips and a time line", async () => {
  const saved: Array<Record<string, unknown>> = [];
  const state = { data: structuredClone(REMINDERS), failed: false, problem: "", reload() {}, savePrefs() {}, saveSchedule: (patch: Record<string, unknown>) => { saved.push(patch); } };
  const view = await mountNode(h(RemindersForm as never, { state, ui } as never));
  try {
    await click(switchOf(view, "Weekly review"));
    assert.deepEqual(saved.pop(), { weeklyReview: true });
    await click(headOf(view, "Weekly review"));
    assert.equal(chipTexts(view).length, 7);
    assert.equal(view.container.querySelectorAll(".coach-rem-chips").length, 1);
    await click([...view.container.querySelectorAll('[role="radio"]')].find((b) => text(b) === "Fri"));
    assert.deepEqual(saved.pop(), { weeklyReview: true, weeklyDay: 5 }, "who picks a day wants it: the row goes on");
    assert.ok(view.container.querySelector(".coach-rem-time"), "the time line");
  } finally { await view.unmount(); }
});

test("reminders: the quiet switch saves null, then brings back the hours it last saw (22:00 to 8:00 when none)", async () => {
  const { api, calls } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    assert.equal(switchOf(view, "Quiet hours").getAttribute("aria-checked"), "false");
    await click(switchOf(view, "Quiet hours"));
    await flush();
    assert.deepEqual(calls.at(-1), { quietHours: { startMinute: 1320, endMinute: 480 } });
    await click(headOf(view, "Quiet hours"));
    const inputs = [...view.container.querySelectorAll<HTMLInputElement>(".coach-rem-time input")];
    assert.deepEqual(inputs.map((i) => i.value), ["22:00", "08:00"]);
    await act(async () => {
      typeInto(inputs[0]!, "23:00");
    });
    await flush();
    assert.deepEqual(calls.at(-1), { quietHours: { startMinute: 1380, endMinute: 480 } });
    await click(switchOf(view, "Quiet hours"));
    await flush();
    assert.deepEqual(calls.at(-1), { quietHours: null });
    await click(switchOf(view, "Quiet hours"));
    await flush();
    assert.deepEqual(calls.at(-1), { quietHours: { startMinute: 1380, endMinute: 480 } }, "the last value seen");
  } finally { await view.unmount(); }
});

test("reminders: a project named Coach (or none) previews the task body as \"Coach\" alone", async () => {
  const { api } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api, projectName: "Coach" } as never));
  try {
    await click(headOf(view, "Before a task"));
    assert.equal(text(view.container.querySelector(".coach-rem-example")!.lastElementChild!), "Coach");
  } finally { await view.unmount(); }
});

/** happy-dom lays nothing out: give chips a width and the line a window, per instance. */
function stubLayout(line: { scrollWidth: number; clientWidth: number }) {
  const scroll = new WeakMap<object, number>();
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const saved = ["scrollWidth", "clientWidth", "scrollLeft", "offsetLeft", "offsetWidth"].map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const);
  const isLine = (el: HTMLElement) => el.classList?.contains("coach-rem-chips");
  Object.defineProperty(proto, "scrollWidth", { configurable: true, get(this: HTMLElement) { return isLine(this) ? line.scrollWidth : 0; } });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get(this: HTMLElement) { return isLine(this) ? line.clientWidth : 0; } });
  Object.defineProperty(proto, "scrollLeft", { configurable: true, get(this: HTMLElement) { return scroll.get(this) ?? 0; }, set(this: HTMLElement, v: number) { scroll.set(this, v); } });
  Object.defineProperty(proto, "offsetLeft", { configurable: true, get(this: HTMLElement) { return this.parentElement && isLine(this.parentElement) ? [...this.parentElement.children].indexOf(this) * 100 : 0; } });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get(this: HTMLElement) { return this.parentElement && isLine(this.parentElement) ? 90 : 0; } });
  return {
    scroll,
    restore: () => { for (const [k, d] of saved) { if (d) Object.defineProperty(proto, k, d); else delete proto[k]; } },
  };
}

test("reminders: a chip line opens with its checked chip in view, and fades only toward the ends that hide more", async () => {
  const rig = stubLayout({ scrollWidth: 700, clientWidth: 200 });
  const { api } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    await click(headOf(view, "Before a task")); // 10 min is the third chip: 200..290, inside 0..200? no: ends at 290
    const line = view.container.querySelector<HTMLElement>(".coach-rem-chips")!;
    assert.equal(line.scrollLeft, 290 - 200 + 8, "the line itself scrolled so the checked chip's end shows");
    assert.ok(line.hasAttribute("data-fade-start"), "scrolled away from its start");
    assert.ok(line.hasAttribute("data-fade-end"), "more chips lie past the end");
    await act(async () => { line.scrollLeft = 0; line.dispatchEvent(new Event("scroll")); });
    assert.equal(line.hasAttribute("data-fade-start"), false);
    assert.ok(line.hasAttribute("data-fade-end"));
    await act(async () => { line.scrollLeft = 500; line.dispatchEvent(new Event("scroll")); });
    assert.ok(line.hasAttribute("data-fade-start"));
    assert.equal(line.hasAttribute("data-fade-end"), false, "scrolled to the end");
  } finally { rig.restore(); await view.unmount(); }
});

test("reminders: no fade when every chip fits", async () => {
  const rig = stubLayout({ scrollWidth: 300, clientWidth: 300 });
  const { api } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    await click(headOf(view, "Before a task"));
    const line = view.container.querySelector<HTMLElement>(".coach-rem-chips")!;
    assert.equal(line.hasAttribute("data-fade-start"), false);
    assert.equal(line.hasAttribute("data-fade-end"), false);
  } finally { rig.restore(); await view.unmount(); }
});

test("reminders: the weekly day chips bring the checked day into view", async () => {
  const rig = stubLayout({ scrollWidth: 700, clientWidth: 200 });
  const state = { data: structuredClone(REMINDERS), failed: false, problem: "", reload() {}, savePrefs() {}, saveSchedule() {} };
  state.data.settings!.weeklyReview = { enabled: true, day: 0, minuteOfDay: 1080 };
  const view = await mountNode(h(RemindersForm as never, { state, ui } as never));
  try {
    await click(headOf(view, "Weekly review"));
    const line = view.container.querySelector<HTMLElement>(".coach-rem-chips")!;
    assert.equal(text(line.querySelector('[aria-checked="true"]')!), "Sun");
    assert.equal(line.scrollLeft, 600 + 90 - 200 + 8, "Sunday is the seventh chip");
    assert.ok(line.hasAttribute("data-fade-start"));
  } finally { rig.restore(); await view.unmount(); }
});

test("reminders css: the fade is an alpha mask, the master-off switches are dimmed, the settings cap is gone", async () => {
  const { readFileSync } = await import("node:fs");
  const sheets = readFileSync(new URL("../widgets/sheets.css", import.meta.url), "utf8");
  const settings = readFileSync(new URL("../widgets/settings.css", import.meta.url), "utf8");
  assert.match(sheets, /mask-image: linear-gradient\(to right, transparent 0, #000 var\(--coach-fade-s\)/);
  assert.match(sheets, /\.coach-rem-row\[data-off\]\) > \.coach-rem-top > \[role="switch"\] \{ opacity: \.55; \}/);
  assert.equal(/coach-settings-reminders[^\n]*max-inline-size/.test(settings), false);
});

test("reminders: with nothing sent at all every row keeps its switch operable and marked as dimmed", async () => {
  const { api, calls } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    await click(stop(view));
    await flush();
    const rows = [...view.container.querySelectorAll<HTMLElement>(".coach-rem-row")];
    assert.ok(rows.length >= 5);
    for (const row of rows) assert.equal(row.getAttribute("data-off"), "true");
    await click(switchOf(view, "Before a task"));
    await flush();
    assert.deepEqual(calls.at(-1), { taskLeadMinutes: null }, "still operable");
  } finally { await view.unmount(); }
});
