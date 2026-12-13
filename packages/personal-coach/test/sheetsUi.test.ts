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
  available: true,
  settings: {
    dailyCheckIn: { enabled: true, minuteOfDay: 480 },
    weeklyReview: { enabled: false, day: 0, minuteOfDay: 1080 },
    eveningWrapUp: { enabled: false, minuteOfDay: 1260 },
    timeZone: "UTC",
  },
  prefs: { enabled: true, taskLeadMinutes: 10, quietHours: null },
};

function RemindersHarness({ api }: { api: Parameters<typeof useReminders>[0] }) {
  const state = useReminders(api, (action, cause) => `${action}: ${(cause as Error).message}`);
  return h(RemindersForm as never, { state, ui } as never);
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

test("reminders: switching off dims the rows but keeps their values, and says so to assistive tech", async () => {
  const { api, calls } = remindersApi();
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    const master = view.container.querySelector<HTMLElement>('[role="switch"]')!;
    assert.equal(master.getAttribute("aria-checked"), "true");
    const lead = () => [...view.container.querySelectorAll<HTMLElement>(".coach-rem-head")].find((b) => text(b).startsWith("Tasks with a time"))!;
    assert.match(text(lead()), /10 min/);
    assert.equal(lead().getAttribute("aria-describedby"), null);
    await click(master);
    await flush();
    assert.deepEqual(calls, [{ enabled: false }]);
    assert.equal(view.container.querySelector(".coach-rem")!.getAttribute("data-on"), "false");
    assert.match(text(lead()), /10 min/, "the value is remembered while off");
    const hint = document.getElementById(lead().getAttribute("aria-describedby")!)!;
    assert.match(text(hint), /Off\./, "the row points at the line that says reminders are off");
    for (const head of view.container.querySelectorAll(".coach-rem-head")) assert.equal(head.getAttribute("aria-describedby"), hint.id);
  } finally { await view.unmount(); }
});

test("reminders: a failed save rolls the switch back and says why", async () => {
  const { api, calls } = remindersApi({ failSave: true });
  const view = await mountNode(h(RemindersHarness as never, { api } as never));
  try {
    const master = () => view.container.querySelector<HTMLElement>('[role="switch"]')!;
    await click(master());
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(master().getAttribute("aria-checked"), "true", "back where it was");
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

test("calendars: ticking an account sends the whole selection, a failed save rolls back, Connect opens the provider", async () => {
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
    const box = (name: string) => [...view.container.querySelectorAll<HTMLElement>('[role="checkbox"]')].find((b) => text(b) === name)!;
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
  } finally { await view.unmount(); }
});

function fakeScope(coach: string[]) {
  const calls: string[] = [];
  const api = { home: async () => ({ today: { count: { done: 2, total: 6 } } }) };
  const scope = createCoachScope({
    makeApi: () => api as never,
    openSession: async () => {},
    friendlyError: (a) => a,
    isCoachProject: (id) => id !== null && id !== undefined && coach.includes(id),
  });
  return { scope, calls };
}

test("the navigator row appears only under a Coach project and opens its day", async () => {
  const { scope } = fakeScope(["life"]);
  const opened: unknown[][] = [];
  const navigation = { openPage: (...args: unknown[]) => { opened.push(args); }, setActiveView: () => {} };
  try {
    const other = await mountNode(h(NavigatorToday as never, { scope, navigation, context: { projectId: "work" } } as never));
    assert.equal(other.container.querySelector(".coach-link"), null);
    await other.unmount();
    const searching = await mountNode(h(NavigatorToday as never, { scope, navigation, context: { projectId: "life", query: "x" } } as never));
    assert.equal(searching.container.querySelector(".coach-link"), null, "not while the navigator is filtering");
    await searching.unmount();
    const mine = await mountNode(h(NavigatorToday as never, { scope, navigation, context: { projectId: "life" } } as never));
    try {
      const link = mine.container.querySelector<HTMLElement>(".coach-link")!;
      assert.equal(text(link), "Today · 2 of 6");
      await click(link);
      assert.equal(opened.length, 1);
      assert.equal(opened[0]![2] && (opened[0]![2] as { projectId: string }).projectId, "life");
    } finally { await mine.unmount(); }
  } finally { scope.dispose(); }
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

test("the master Send reminders switch is named by its visible text", async () => {
  const view = await mountNode(h(RemindersForm as never, { state: { data: REMINDERS, failed: false, problem: "", reload() {}, saveSchedule() {}, savePrefs() {} }, ui } as never));
  try {
    const master = view.container.querySelector<HTMLElement>('[role="switch"]')!;
    const id = master.getAttribute("aria-labelledby");
    assert.ok(id, "labelled by an element");
    assert.equal(text(view.container.ownerDocument.getElementById(id!)!), "Send reminders");
  } finally { await view.unmount(); }
});
