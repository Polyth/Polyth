// What a notification asks of the page, and the rhythm row of the reminders sheet, mounted for real.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { CoachRemindersDto } from "../widgets/api.ts";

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
const { parseCoachIntent } = await import("../widgets/packageIntent.ts");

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

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
const text = (el: ParentNode | null | undefined) => (el as HTMLElement | null)?.textContent ?? "";
const button = (c: ParentNode, label: string | RegExp) => [...c.querySelectorAll("button")].find((b) => typeof label === "string" ? text(b) === label : label.test(text(b))) as HTMLButtonElement | undefined;
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });

test("only known intents are parsed", () => {
  assert.deepEqual(parseCoachIntent("run:abc-1:easy"), { kind: "run", routineId: "abc-1", mode: "easy" });
  assert.deepEqual(parseCoachIntent("run:abc:full"), { kind: "run", routineId: "abc", mode: "full" });
  assert.deepEqual(parseCoachIntent("today"), { kind: "today" });
  assert.deepEqual(parseCoachIntent("week"), { kind: "week" });
  assert.deepEqual([parseCoachIntent("moment:2026-12-21:o1"), parseCoachIntent("moment:o1")], [{ kind: "moment", day: "2026-12-21", id: "o1" }, undefined]);
  assert.deepEqual(parseCoachIntent("week:w3"), { kind: "week", weekId: "w3" });
  assert.deepEqual([parseCoachIntent("matters"), parseCoachIntent("matter:m1"), parseCoachIntent("matter:")], [{ kind: "matters" }, { kind: "matters", id: "m1" }, undefined]);
  for (const place of ["compose", "path", "about", "chats"]) assert.deepEqual(parseCoachIntent(place), { kind: place });
  assert.equal(parseCoachIntent(null), undefined);
  for (const bad of ["run:abc:fast", "run::easy", "run:abc", "Today", "", "open:today", "goals"]) assert.equal(parseCoachIntent(bad), undefined, bad);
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

async function mountRhythm(options: { fail?: boolean; prefs?: Record<string, unknown>; rhythm?: "active" | "moderate" | "off" | undefined } = {}) {
  const saved: Array<Record<string, unknown>> = [];
  const api = {
    reminders: async () => ({ ...structuredClone(REMINDERS), ...(options.rhythm !== undefined ? { rhythm: options.rhythm } : {}), prefs: { ...REMINDERS.prefs, ...options.prefs } }),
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

const says = (c: ParentNode) => text(c.querySelector(".coach-rem-says"));

test("how often the coach may write: three answers, one sentence for the chosen one, a pick saves through the profile", async () => {
  const view = await mountRhythm();
  try {
    assert.equal(text(document.getElementById(segment(view.container).getAttribute("aria-labelledby")!)!), "How often may the coach write by itself?");
    assert.deepEqual([...segment(view.container).querySelectorAll("button")].map(text), ["Actively", "Moderately", "On schedule"]);
    assert.equal(pressed(view.container), "Actively");
    assert.equal(says(view.container), "If a practice doesn't work out, I offer an easier one the same day, and after three quiet days I write once.");
    await click(button(segment(view.container), "Moderately"));
    await settle();
    assert.deepEqual(view.saved, [{ rhythm: "moderate" }]);
    assert.equal(pressed(view.container), "Moderately");
    assert.equal(says(view.container), "After 7 quiet days I write once.");
    await click(button(segment(view.container), "On schedule"));
    await settle();
    assert.equal(says(view.container), "I write only at the hours below.");
    await click(button(segment(view.container), "On schedule"));
    assert.equal(view.saved.length, 2, "the chosen one is not saved again");
    assert.equal(view.saved[1]!.rhythm, "off", "the stored value keeps its name");
  } finally { await view.unmount(); }
  const { SILENCE_DAYS } = await import("../src/outreach.ts");
  assert.deepEqual(SILENCE_DAYS, { active: 3, moderate: 7 }, "the sentences say what the server does");
});

test("on schedule with every hour off, it says that nothing will come; one hour on is a schedule", async () => {
  for (const [prefs, sentence] of [
    [{ taskLeadMinutes: null, practiceLeadMinutes: null }, "All the hours below are off, so nothing will come except what you ask for."],
    [{ taskLeadMinutes: null, practiceLeadMinutes: 0 }, "I write only at the hours below."],
  ] as const) {
    const view = await mountRhythm({ rhythm: "off", prefs });
    try { assert.equal(says(view.container), sentence); } finally { await view.unmount(); }
  }
});

test("a failed rhythm save puts the previous choice back and says why", async () => {
  const view = await mountRhythm({ fail: true, rhythm: "moderate" });
  try {
    assert.equal(pressed(view.container), "Moderately");
    await click(button(segment(view.container), "On schedule"));
    await settle();
    assert.equal(pressed(view.container), "Moderately", "rolled back");
    assert.match(text(view.container.querySelector('[role="alert"]')), /offline/);
  } finally { await view.unmount(); }
});

test("a person who never started a plan sees the rhythm Start the plan will set (Active)", async () => {
  const view = await mountRhythm({ rhythm: undefined });
  try { assert.equal(pressed(view.container), "Actively"); } finally { await view.unmount(); }
});
