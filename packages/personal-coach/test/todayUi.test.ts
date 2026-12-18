// The day page mounted for real (React in happy-dom): the real client and API
// run against a small stateful fake server, so what is asserted is the route
// and body that would leave the browser.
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
const { ChatsList } = await import("../widgets/ChatsList.tsx");
const { createCoachApi } = await import("../widgets/api.ts");
const { createCoachJourneyApi } = await import("../widgets/journeyApi.ts");
const { createCoachClient } = await import("../widgets/store.ts");
const { coachLocalEpoch } = await import("../widgets/coachTime.ts");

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
const startOfToday = coachLocalEpoch(dayKey, 0, "UTC");
const DUE = Math.floor((NOW + 120 * MIN) / MIN) * MIN;
const REMINDER = new Date(DUE - 10 * MIN).toISOString();
const SOON = Math.floor((NOW + 30 * MIN) / MIN) * MIN;

interface Call { method: string; path: string; body?: Record<string, unknown> }
function fakeServer(options: { eventsFail?: boolean; calendar?: boolean; sendFails?: number; conversations?: unknown; cleared?: boolean; firstRun?: boolean; replying?: boolean; gate?: Promise<void> } = {}) {
  const calls: Call[] = [];
  const state = {
    open: [
      // The earliest open item is the Next-up card's; the others stay rows with their menus.
      { id: "warm", title: "Stretch", status: "open", plannedFor: NOW, dueAt: SOON },
      { id: "check", title: "Write the checklist", status: "open", plannedFor: NOW, dueAt: DUE, goalId: "g1", estimateMinutes: 90, reminder: { at: REMINDER, state: "pending" } },
      { id: "read", title: "Read 20 pages", status: "open", plannedFor: NOW },
      { id: "mom", title: "Call mom", status: "open", plannedFor: NOW },
    ] as CoachCommitmentDto[],
    done: [{ id: "run", title: "Easy run", status: "done", plannedFor: NOW, completedAt: NOW }] as CoachCommitmentDto[],
    sendsLeft: options.sendFails ?? 0,
  };
  if (options.firstRun) { state.open.length = 0; state.done.length = 0; }
  const home = (): CoachHomeDto => ({
    revision: 1, date: dayKey,
    profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: "complete", updatedAt: 1 },
    today: {
      actions: state.open.map((c) => ({ ...c })), total: state.open.length, routines: [],
      done: state.done.map((c) => ({ ...c })),
      count: { done: state.done.length, total: state.done.length + state.open.length },
    },
    attention: { overdue: [], overdueTotal: 0, overloaded: false },
    upcoming: { items: [], total: 0 },
    activeGoals: options.firstRun ? [] : [{ id: "g1", title: "Ship it", status: "active", priority: 3 }], activeGoalTotal: options.firstRun ? 0 : 1,
    goalTitles: { g1: "Ship it" },
    calendar: { enabled: options.calendar === true },
    projectName: "Summer shape", suggestionCount: 0, reviewDue: false,
  });
  const take = (id: string) => { const i = state.open.findIndex((c) => c.id === id); return i < 0 ? undefined : state.open.splice(i, 1)[0]; };
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    const [bare] = path.split("?");
    let m: RegExpMatchArray | null;
    if (bare === "/api/personal-coach/home") return home();
    if (bare === "/api/personal-coach/goals") return { goals: [] };
    if (bare === "/api/personal-coach/commitments" && method === "GET") return { commitments: [] };
    if (bare === "/api/personal-coach/routines") return { routines: [] };
    if (bare === "/api/personal-coach/conversations") {
      if (options.firstRun) return { today: dayKey, conversations: [] };
      return options.conversations ?? { today: dayKey, conversations: [], whisper: { sessionId: "s-day", text: "Want me to move reading to tomorrow?", at: NOW, replying: options.replying === true } };
    }
    if (bare === "/api/personal-coach/calendar-events") {
      if (options.eventsFail) throw new Error("calendar down");
      return { day: dayKey, timeZone: "UTC", events: [{ id: "e1", calendarId: "c", title: "Dentist", start: new Date(NOW + 200 * MIN).toISOString(), end: new Date(NOW + 260 * MIN).toISOString(), allDay: false, status: "confirmed", busy: true }] };
    }
    if (bare === "/api/personal-coach/session") {
      if (options.gate) await options.gate;
      if (state.sendsLeft > 0) { state.sendsLeft--; throw new Error("offline"); }
      return { sessionId: "s-day", dayKey };
    }
    if ((m = bare!.match(/commitments\/([^/]+)\/complete$/))) { const c = take(m[1]!); if (c) state.done.unshift({ ...c, status: "done", completedAt: NOW }); return c; }
    if ((m = bare!.match(/commitments\/([^/]+)\/reopen$/))) {
      const i = state.done.findIndex((c) => c.id === m![1]);
      const [c] = state.done.splice(i, 1);
      const back = { ...c!, status: "open" as const, ...(body?.reminderAt ? { reminder: { at: String(body.reminderAt), state: "pending" as const } } : {}) };
      state.open.unshift(back);
      return back;
    }
    if (bare!.endsWith("/reschedule") && options.cleared) return { id: "x", title: "x", status: "open", reminderCleared: true };
    return { id: "x", title: "x", status: "open" };
  };
  const transport = {
    get: (p: string) => route("GET", p),
    post: (p: string, b?: unknown) => route("POST", p, b as Record<string, unknown>),
    put: (p: string, b?: unknown) => route("PUT", p, b as Record<string, unknown>),
    patch: (p: string, b?: unknown) => route("PATCH", p, b as Record<string, unknown>),
    delete: (p: string) => route("DELETE", p),
  };
  return { calls, transport };
}

const flush = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await act(async () => { await Promise.resolve(); }); };
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function mount(options: Parameters<typeof fakeServer>[0] & { openSheet?: (which: string) => void; only?: (props: { api: any; client: any }) => Promise<ReactNode> } = {}) {
  const server = fakeServer(options);
  const opened: string[] = [];
  const api = createCoachJourneyApi(createCoachApi("p1", server.transport as never), "p1", server.transport as never);
  const client = createCoachClient({ api, openSession: async (id) => { opened.push(id); }, friendlyError: (a, c) => `${a}: ${(c as Error).message}` });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const props = { api, client, ui, friendlyError: (a: string) => a, openSettings: () => {}, ...(options.openSheet ? { openSheet: options.openSheet } : {}) };
  const node = options.only ? await options.only(props) : h(CoachWorkspace as never, props as never);
  await act(async () => { root.render(node); });
  await settle();
  return { ...server, opened, container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

const text = (el: ParentNode) => (el as HTMLElement).textContent ?? "";
const byLabel = (c: ParentNode, label: string) => [...c.querySelectorAll("[aria-label]")].find((e) => e.getAttribute("aria-label") === label) as HTMLElement | undefined;
const entry = (c: ParentNode, id: string) => c.querySelector<HTMLButtonElement>(`[data-entry="${id}"]`);
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const typeInto = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const proto = el instanceof dom.HTMLTextAreaElement ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const bead = (c: ParentNode, title: string) => c.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${title}"]`)!;
const caption = (c: ParentNode) => [...c.querySelectorAll(".coach-day-cap")].map(text).find((t) => t.startsWith("Today")) ?? "";

test("Today reads as one thread: word row, caption from home.today.count, the first open item in the Next-up card", async () => {
  const view = await mount();
  try {
    const nav = view.container.querySelector("nav")!;
    assert.equal(nav.getAttribute("aria-label"), "Coach views");
    assert.deepEqual([...nav.querySelectorAll("a")].map(text), ["Today", "Path", "Week"]);
    assert.equal(nav.querySelector('[aria-current="page"]')!.textContent, "Today");
    assert.equal(caption(view.container), "Today · 1 of 5");
    assert.equal(view.container.querySelector(".coach-next .coach-next-title")!.textContent, "Stretch", "the first open item is the Next-up card");
    assert.equal(view.container.querySelector('[data-key="task:warm"]'), null, "…and is not repeated in the list");
    assert.match(text(view.container.querySelector(".coach-whisper")!), /Coach · .*Want me to move reading/);
    const label = view.container.querySelector<HTMLElement>('button[aria-label^="Write the checklist,"]')!;
    assert.match(label.getAttribute("aria-label")!, /^Write the checklist, .+, options$/);
    assert.equal(bead(view.container, "Write the checklist").getAttribute("aria-checked"), "false");
  } finally { await view.unmount(); }
});

test("tick: the bead toggles in place, the count moves at once, Undo calls reopen with the old reminder", async () => {
  const view = await mount();
  try {
    await click(bead(view.container, "Write the checklist"));
    await flush();
    assert.deepEqual(view.calls.filter((c) => c.path.endsWith("/complete")).map((c) => c.path), ["/api/personal-coach/commitments/check/complete"]);
    assert.equal(bead(view.container, "Write the checklist").getAttribute("aria-checked"), "true", "the row stays where it was");
    assert.equal(caption(view.container), "Today · 2 of 5");
    const whisper = view.container.querySelector(".coach-whisper")!;
    assert.equal(whisper.getAttribute("role"), "status");
    assert.match(text(whisper), /Done:\s*Write the checklist/);
    const undo = [...whisper.querySelectorAll("button")].find((b) => text(b) === "Undo")!;
    await click(undo);
    await flush();
    const reopen = view.calls.find((c) => c.path.endsWith("/reopen"))!;
    assert.equal(reopen.method, "POST");
    assert.equal(reopen.path, "/api/personal-coach/commitments/check/reopen");
    assert.equal(reopen.body!.reminderAt, REMINDER);
    assert.equal(bead(view.container, "Write the checklist").getAttribute("aria-checked"), "false");
    assert.equal(caption(view.container), "Today · 1 of 5");
  } finally { await view.unmount(); }
});

test("after 6 seconds the ticked row leaves for Done", async (t) => {
  const view = await mount();
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await click(bead(view.container, "Write the checklist"));
    await flush();
    assert.equal(bead(view.container, "Write the checklist").getAttribute("aria-checked"), "true");
    await act(async () => { t.mock.timers.tick(5900); });
    assert.equal(bead(view.container, "Write the checklist")?.getAttribute("aria-checked"), "true", "still held at 5.9 s");
    await act(async () => { t.mock.timers.tick(200); });
    await flush();
    assert.equal(view.container.querySelector('[role="checkbox"][aria-label="Write the checklist"]'), null, "gone from the open list");
    assert.doesNotMatch(text(view.container.querySelector(".coach-dock")!), /Undo/);
    assert.equal(view.container.querySelector(".coach-next .coach-next-title")!.textContent, "Stretch");
    const fold = [...view.container.querySelectorAll("button")].find((b) => /^Done · 2$/.test(text(b)))!;
    await click(fold);
    assert.ok(byLabel(view.container, "Write the checklist") || [...view.container.querySelectorAll(".coach-day-title")].some((e) => text(e) === "Write the checklist"));
  } finally { t.mock.timers.reset(); await view.unmount(); }
});

test("a refused tick restores the row and says so in the whisper slot", async () => {
  const view = await mount();
  try {
    const original = view.transport.post;
    view.transport.post = async (path: string, body?: unknown) => {
      if (path.endsWith("/complete")) { view.calls.push({ method: "POST", path }); throw new Error("no"); }
      return original(path, body);
    };
    await click(bead(view.container, "Call mom"));
    await flush();
    assert.equal(bead(view.container, "Call mom").getAttribute("aria-checked"), "false");
    assert.equal(caption(view.container), "Today · 1 of 5");
    assert.match(text(view.container.querySelector(".coach-whisper")!), /Could not mark “Call mom” done/);
  } finally { await view.unmount(); }
});

test("the task menu calls the right routes with the right bodies", async () => {
  const view = await mount();
  try {
    const row = () => view.container.querySelector<HTMLElement>('[data-key="task:check"]')!;
    await click(entry(row(), "tomorrow"));
    await flush();
    const moved = view.calls.find((c) => c.path.endsWith("/commitments/check/reschedule"))!;
    const tomorrow = startOfToday + 86_400_000;
    assert.equal(moved.body!.plannedFor, tomorrow);
    assert.equal(moved.body!.dueAt, tomorrow + (DUE - coachLocalEpoch(new Date(DUE).toISOString().slice(0, 10), 0, "UTC")));

    await click(entry(view.container.querySelector('[data-key="task:read"]')!, "tomorrow"));
    await flush();
    const untimed = view.calls.find((c) => c.path.endsWith("/commitments/read/reschedule"))!;
    assert.deepEqual(Object.keys(untimed.body!).sort(), ["plannedFor"], "a task without a time sends plannedFor only");

    await click(entry(row(), "ten-before"));
    await flush();
    const reminder = view.calls.find((c) => c.method === "PUT" && c.path.endsWith("/commitments/check/reminder"))!;
    assert.equal(reminder.body!.at, REMINDER);
    assert.equal(entry(row(), "ten-before")!.getAttribute("aria-checked"), "true", "the current choice carries the check");
    await click(entry(row(), "remind-none"));
    await flush();
    assert.equal(view.calls.filter((c) => c.method === "PUT").at(-1)!.body!.at, null);
    assert.equal(entry(view.container.querySelector('[data-key="task:read"]')!, "ten-before"), null, "no relative reminder without a time");

    await click(entry(row(), "edit"));
    const input = row().querySelector<HTMLInputElement>("form input")!;
    await typeInto(input, "Write the onboarding checklist");
    await act(async () => { row().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    const edit = view.calls.find((c) => c.method === "PATCH")!;
    assert.equal(edit.path, "/api/personal-coach/commitments/check");
    assert.deepEqual(edit.body, { title: "Write the onboarding checklist" });

    await click(entry(view.container.querySelector('[data-key="task:mom"]')!, "skip"));
    await flush();
    assert.ok(view.calls.some((c) => c.method === "POST" && c.path.endsWith("/commitments/mom/skip")));

    await click(entry(row(), "ask"));
    assert.match((view.container.querySelector("textarea") as HTMLTextAreaElement).value, /Write the checklist/);
    await click(entry(row(), "goal"));
    assert.equal(view.container.querySelector('nav [aria-current="page"]')!.textContent, "Path");
  } finally { await view.unmount(); }
});

test("the composer sends to the one coach thread, opens it, and keeps the draft (and its id) when sending fails", async () => {
  const view = await mount({ sendFails: 1 });
  try {
    const field = () => view.container.querySelector("textarea") as HTMLTextAreaElement;
    const send = () => byLabel(view.container, "Send") as HTMLButtonElement;
    await click(send());
    assert.equal(view.calls.some((c) => c.path.endsWith("/session")), false, "an empty draft sends nothing");
    assert.equal(view.container.querySelector("[aria-label='Attach files']"), null, "there is no attach button");

    await typeInto(field(), "Can you find a slot for a run?");
    await click(send());
    await flush();
    assert.equal(field().value, "Can you find a slot for a run?", "the draft survives a failed send");
    assert.match(text(view.container.querySelector(".coach-whisper")!), /Could not send/);
    await click(send());
    await flush();
    const sessions = view.calls.filter((c) => c.path.endsWith("/session"));
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1]!.body!.thread, true);
    assert.equal(sessions[1]!.body!.day, undefined);
    assert.equal(sessions[1]!.body!.text, "Can you find a slot for a run?");
    assert.equal(sessions[1]!.body!.timeZone, "UTC");
    assert.match(String(sessions[1]!.body!.clientId), /^[0-9a-f-]{36}$/);
    assert.equal(sessions[1]!.body!.clientId, sessions[0]!.body!.clientId, "a retry reuses the id");
    assert.deepEqual(view.opened, ["s-day"]);
    assert.equal(field().value, "");

    await typeInto(field(), "Same words");
    await click(send());
    await flush();
    const next = view.calls.filter((c) => c.path.endsWith("/session")).at(-1)!;
    assert.notEqual(next.body!.clientId, sessions[0]!.body!.clientId, "a new message gets a new id");
  } finally { await view.unmount(); }
});

test("Enter sends, Shift+Enter does not, composing text never sends", async () => {
  const view = await mount();
  try {
    const field = view.container.querySelector("textarea") as HTMLTextAreaElement;
    await typeInto(field, "hello");
    const press = (init: Record<string, unknown>) => act(async () => {
      field.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }) as unknown as Event);
    });
    await press({ shiftKey: true });
    await press({ isComposing: true });
    await flush();
    assert.equal(view.calls.some((c) => c.path.endsWith("/session")), false);
    await press({});
    await flush();
    assert.equal(view.calls.filter((c) => c.path.endsWith("/session")).length, 1);
  } finally { await view.unmount(); }
});

test("a failing events call leaves the tasks visible and shows no error", async () => {
  const view = await mount({ calendar: true, eventsFail: true });
  try {
    assert.ok(view.calls.some((c) => c.path.startsWith("/api/personal-coach/calendar-events?day=")));
    assert.ok(bead(view.container, "Write the checklist"));
    assert.equal(view.container.querySelector('[role="alert"]'), null);
    assert.equal(text(view.container).includes("calendar down"), false);
  } finally { await view.unmount(); }
});

test("events join the day as plain text rows when the call succeeds", async () => {
  const view = await mount({ calendar: true });
  try {
    const event = view.container.querySelector<HTMLElement>('[data-event] [role="text"]')!;
    assert.match(event.getAttribute("aria-label")!, /^Dentist, /);
    assert.equal(view.container.querySelector("[data-event] button"), null, "an event is not interactive");
  } finally { await view.unmount(); }
});

test("the earlier-chats sheet lists the conversations and opens one; New conversation opens today's", async () => {
  const conversations = { today: dayKey, whisper: undefined, conversations: [
    { sessionId: "s-day", kind: "day", dayKey, title: "Saturday, Dec 12", updatedAt: NOW, busy: true, preview: "<b>bold</b> stays text" },
    { sessionId: "s-old", kind: "day", dayKey: "2000-01-01", title: "Saturday, Jan 1", updatedAt: NOW - 86_400_000 * 3, busy: false, preview: "Good week." },
  ] };
  const view = await mount({ conversations, only: async (props) => h(ChatsList as never, {
    client: props.client, ui, today: dayKey, timeZone: "UTC", loaded: true, onOpened: () => {},
    conversations: (await props.api.conversations()).conversations,
  } as never) });
  try {
    const titles = [...view.container.querySelectorAll(".coach-day-row .coach-day-title")].map(text);
    assert.deepEqual(titles, ["Today", "Saturday, Jan 1", "New conversation"]);
    assert.equal(text(view.container).includes("<b>bold</b> stays text"), true, "a preview is plain text");
    assert.equal(view.container.querySelector(".coach-day-ell b"), null);
    await click([...view.container.querySelectorAll("button.coach-day-main")].find((b) => text(b).startsWith("Saturday, Jan 1")));
    assert.deepEqual(view.opened, ["s-old"]);
    await click([...view.container.querySelectorAll("button")].find((b) => text(b) === "New conversation"));
    await flush();
    const body = view.calls.filter((c) => c.path.endsWith("/session")).at(-1)!.body!;
    assert.deepEqual(body, { day: true });
    assert.equal(view.opened.at(-1), "s-day");
  } finally { await view.unmount(); }
});

test("a move that had to drop the reminder says so in the whisper slot", async () => {
  const view = await mount({ cleared: true });
  try {
    await click(entry(view.container.querySelector('[data-key="task:check"]')!, "tomorrow"));
    await flush();
    assert.match(text(view.container.querySelector(".coach-whisper")!), /reminder was removed/);
  } finally { await view.unmount(); }
});

test("while the coach replies the whisper is still the button that opens today's conversation", async () => {
  const view = await mount({ replying: true });
  try {
    const whisper = view.container.querySelector<HTMLElement>(".coach-whisper")!;
    assert.equal(whisper.tagName, "BUTTON");
    assert.equal(whisper.getAttribute("aria-label"), "Open today’s conversation");
    assert.match(text(whisper), /replying/i, "the working text stays");
    assert.ok(whisper.querySelector(".coach-whisper-mark, [class*='spinner' i]") || whisper.children.length >= 2, "the working mark stays");
    await click(whisper);
    assert.deepEqual(view.opened, ["s-day"]);
  } finally { await view.unmount(); }
});

test("first-run starters send one message at a time and a repeat after a failure reuses its id", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const view = await mount({ firstRun: true, gate, sendFails: 0 });
  try {
    const starters = () => [...view.container.querySelectorAll<HTMLButtonElement>("button.coach-day-start")];
    assert.equal(starters().length, 3);
    assert.equal(view.container.querySelector("[data-key]"), null, "no thread rows on a first run");
    await click(starters()[0]);
    await click(starters()[0]);
    await click(starters()[1]);
    assert.equal(view.calls.filter((c) => c.path.endsWith("/session")).length, 1, "one send in flight");
    assert.ok(starters().every((b) => b.disabled && b.getAttribute("aria-busy") === "true"), "inert and busy while sending");
    release();
    await flush();
  } finally { await view.unmount(); }

  const failing = await mount({ firstRun: true, sendFails: 1 });
  try {
    const first = () => failing.container.querySelector<HTMLButtonElement>("button.coach-day-start")!;
    await click(first()); await flush();
    await click(first()); await flush();
    const sessions = failing.calls.filter((c) => c.path.endsWith("/session"));
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0]!.body!.clientId, sessions[1]!.body!.clientId, "the retry reuses the id");
    assert.equal(sessions[0]!.body!.text, sessions[1]!.body!.text);
  } finally { await failing.unmount(); }
});

test("first run offers the optional reminders / calendar line; an empty day (a goal, no actions) does not", async () => {
  const asked: string[] = [];
  const first = await mount({ firstRun: true, openSheet: (which) => asked.push(which) });
  try {
    const line = first.container.querySelector(".coach-day-optional")!;
    assert.equal(text(line), "Optional:turn on reminders·connect a calendar", "the spaces are the row's gap");
    await click([...line.querySelectorAll("button")].find((b) => text(b) === "turn on reminders"));
    await click([...line.querySelectorAll("button")].find((b) => text(b) === "connect a calendar"));
    assert.deepEqual(asked, ["reminders", "calendars"]);
  } finally { await first.unmount(); }
  const empty = await mount({ openSheet: () => {} });
  try {
    assert.equal(empty.container.querySelector(".coach-day-optional"), null);
    assert.equal(empty.container.querySelector("button.coach-day-start"), null, "an ordinary day has no starters");
  } finally { await empty.unmount(); }
});

test("first run has the quiet add row: it adds a task with no model turn", async () => {
  const view = await mount({ firstRun: true, openSheet: () => {} });
  try {
    const row = view.container.querySelector<HTMLButtonElement>("button.coach-day-add")!;
    assert.equal(text(row), "Add a task");
    const children = [...view.container.querySelector(".coach-day--first")!.children];
    const starters = children.findIndex((c) => c.classList.contains("coach-day-starters"));
    assert.ok(children.indexOf(row) > starters, "after the starter rows");
    assert.ok(children.indexOf(row) < children.findIndex((c) => c.classList.contains("coach-day-optional")), "before the optional line");
    await click(row);
    await typeInto(view.container.querySelector<HTMLInputElement>('input[aria-label="Add a task"]')!, "Stretch");
    await act(async () => { view.container.querySelector(".coach-day-addform")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    const post = view.calls.find((c) => c.method === "POST" && c.path === "/api/personal-coach/commitments");
    assert.equal(post?.body?.title, "Stretch");
    assert.equal(view.calls.filter((c) => c.path.endsWith("/session")).length, 0, "no coach turn");
  } finally { await view.unmount(); }
});

test("Edit… has an optional time: set, change and clear send dueAt on the task's day", async () => {
  const view = await mount();
  try {
    const row = (key: string) => view.container.querySelector<HTMLElement>(`[data-key="task:${key}"]`)!;
    const submit = () => act(async () => { row(open).querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    let open = "read";
    await click(entry(row("read"), "edit"));
    const time = () => row(open).querySelector<HTMLInputElement>('input[type="time"]')!;
    assert.equal(time().getAttribute("aria-label"), "Time");
    assert.equal(time().value, "", "no time yet");
    await typeInto(time(), "14:30");
    await submit();
    await flush();
    const set = view.calls.filter((c) => c.method === "PATCH").at(-1)!;
    assert.equal(set.path, "/api/personal-coach/commitments/read");
    assert.deepEqual(set.body, { dueAt: coachLocalEpoch(dayKey, 14 * 60 + 30, "UTC") }, "only the time is sent");

    open = "check";
    await click(entry(row("check"), "edit"));
    assert.equal(time().value, new Date(DUE).toISOString().slice(11, 16), "prefilled with the current time");
    await typeInto(time(), "");
    await submit();
    await flush();
    assert.deepEqual(view.calls.filter((c) => c.method === "PATCH").at(-1)!.body, { dueAt: null }, "clearing sends null");
  } finally { await view.unmount(); }
});
