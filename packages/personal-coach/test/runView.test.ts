// The run view and the finish screen mounted for real (React in happy-dom), against a fake API.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { CoachHomeDto, CoachResultResponse } from "../widgets/api.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event, KeyboardEvent: dom.KeyboardEvent,
  localStorage: dom.localStorage,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RunView } = await import("../widgets/RunView.tsx");
const { default: CoachWorkspace } = await import("../widgets/CoachWorkspace.tsx");
const { createCoachApi } = await import("../widgets/api.ts");
const { createCoachJourneyApi } = await import("../widgets/journeyApi.ts");
const { createCoachClient } = await import("../widgets/store.ts");
const model = await import("../widgets/runModel.ts");

type Props = Record<string, unknown> & { children?: ReactNode };
// Menu content is drawn only while `open`, like the host's sheet.
const ui = {
  Button: ({ children, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", ...rest }, children),
  IconButton: ({ label, icon: _i, busy: _b, variant: _v, size: _s, ...rest }: Props) => h("button", { type: "button", "aria-label": label, ...rest }),
  TextInput: (props: Props) => h("input", props),
  Textarea: ({ autoGrow: _a, minRows: _n, maxRows: _m, ...rest }: Props) => h("textarea", rest),
  Select: () => null,
  Menu: ({ children, renderContent, open, entries }: Props) => h("div", null,
    typeof children === "function" ? (children as (t: object) => ReactNode)({}) : null,
    renderContent && open ? (renderContent as (c: object) => ReactNode)({ close() {}, sheet: false }) : null,
    ((entries as Array<{ id: string; label: string; onSelect(): void }> | undefined) ?? []).map((e) => h("button", { key: e.id, type: "button", "data-entry": e.id, onClick: e.onSelect }, e.label))),
};

const NOW = Date.now();
const SEC = 1000;
const dayKey = new Date(NOW).toISOString().slice(0, 10);
const text = (el: ParentNode | null | undefined) => (el as HTMLElement | null)?.textContent ?? "";
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const button = (c: ParentNode, label: string | RegExp) => [...c.querySelectorAll("button")].find((b) => typeof label === "string" ? text(b) === label || b.getAttribute("aria-label") === label : label.test(text(b)) || label.test(b.getAttribute("aria-label") ?? "")) as HTMLButtonElement | undefined;
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const settle = async () => { for (let i = 0; i < 4; i++) await wait(5); };
const key = (name: string, target: EventTarget = document.body) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const proto = Object.getPrototypeOf(el);
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});

interface Call { method: string; path: string; body?: Record<string, unknown> }
const reply = (over: Partial<CoachResultResponse> = {}, resultOver: Record<string, unknown> = {}): CoachResultResponse => ({
  result: { id: "res1", kind: "routine", itemId: "r1", date: dayKey, outcome: "done", createdAt: 1, updatedAt: 1, ...resultOver } as never,
  reply: { headline: { kind: "first" } },
  ...over,
});
interface Server { calls: Call[]; post?: (body: Record<string, unknown>) => CoachResultResponse | Error; patch?: (body: Record<string, unknown>) => CoachResultResponse | Error; offer?: (body: Record<string, unknown>) => CoachResultResponse | Error }
function transportFor(server: Server) {
  const answer = async (value: CoachResultResponse | Error | undefined, fallback: CoachResultResponse) => { const v = value ?? fallback; if (v instanceof Error) throw v; return v; };
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    server.calls.push({ method, path, ...(body ? { body } : {}) });
    if (path.endsWith("/offer")) return answer(server.offer?.(body!), reply());
    if (method === "POST" && path.endsWith("/results")) return answer(server.post?.(body!), reply());
    if (method === "PATCH") return answer(server.patch?.(body!), reply());
    if (method === "DELETE") return { ok: true };
    return {};
  };
  return {
    get: (p: string) => route("GET", p), post: (p: string, b?: unknown) => route("POST", p, b as never),
    put: (p: string, b?: unknown) => route("PUT", p, b as never), patch: (p: string, b?: unknown) => route("PATCH", p, b as never),
    delete: (p: string) => route("DELETE", p),
  };
}

const morning = () => model.buildPlan({
  kind: "routine", id: "r1", title: "Morning routine",
  steps: [{ title: "Neck", minutes: 4, cue: "Shoulders down, neck long." }, { title: "Squats", sets: 3, reps: 12 }, { title: "Plank", minutes: 3 }],
  easy: { minutes: 8, summary: "Only the neck" },
});
const jobs = () => model.buildPlan({ kind: "commitment", id: "c1", title: "Job search", steps: [{ title: "Review new openings" }, { title: "Apply", reps: 2, unit: "applications" }, { title: "Write to someone in the field" }] });

async function mountRun(plan: ReturnType<typeof morning>, opts: { state?: ReturnType<typeof model.createRun>; finish?: "done" | "easy"; server?: Partial<Server> } = {}) {
  localStorage.clear();
  const server: Server = { calls: [], ...opts.server };
  const api = createCoachApi("p1", transportFor(server) as never);
  const exits: string[] = [];
  const said: string[] = [];
  const discussed: string[] = [];
  const state = opts.state ?? model.createRun(plan, dayKey, Date.now());
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(h(RunView as never, {
      api, ui, projectId: "p1", plan, start: { state, ...(opts.finish ? { finish: opts.finish } : {}) },
      onExit: (r: string) => exits.push(r), say: (s: string) => said.push(s), onDiscuss: (s: string) => discussed.push(s),
    } as never));
  });
  await settle();
  return { container, calls: server.calls, exits, said, discussed, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const stored = () => localStorage.getItem(model.runKey("p1"));

test("timed step: title, segments, dial, controls, footer and labels", async () => {
  const view = await mountRun(morning());
  try {
    const c = view.container;
    assert.equal(text(c.querySelector(".coach-run-name")), "Morning routine");
    assert.equal(c.querySelectorAll(".coach-run-segs li").length, 3);
    assert.equal(c.querySelector('.coach-run-segs li[data-state="current"]') !== null, true);
    assert.match(text(c.querySelector(".coach-run-kicker")), /Step 1 of 3/);
    assert.equal(text(c.querySelector(".coach-run-step-title")), "Neck");
    assert.match(text(c.querySelector(".coach-run-big")), /^(4:00|3:5\d)$/);
    assert.equal(text(c.querySelector(".coach-run-caption")), "of 4:00");
    assert.match(text(c.querySelector(".coach-run-cue")), /Shoulders down/);
    assert.equal(text(c.querySelector(".coach-run-next")), "Next: Squats · 3 × 12");
    for (const label of ["Stop", "Signal", "Previous step", "Next step", "Add 30 seconds", "Pause"]) assert.ok(button(c, label), label);
    assert.equal(button(c, "Signal")!.getAttribute("aria-pressed"), "true");
    assert.ok(button(c, "Easy version · 8 min") && button(c, "Mark as done"));
    assert.equal(c.querySelectorAll(".coach-run-primary").length, 1, "one filled control");
    assert.ok(stored(), "the run is persisted on start");
  } finally { await view.unmount(); }
});

test("play and pause toggle, +30 s extends the dial, the signal setting is remembered", async () => {
  const view = await mountRun(morning());
  try {
    const c = view.container;
    await click(button(c, "Pause"));
    assert.ok(button(c, "Resume"));
    await click(button(c, "Add 30 seconds"));
    assert.equal(text(c.querySelector(".coach-run-caption")), "of 4:30");
    await click(button(c, "Resume"));
    assert.ok(button(c, "Pause"));
    await click(button(c, "Signal"));
    assert.equal(button(c, "Signal")!.getAttribute("aria-pressed"), "false");
    assert.equal(localStorage.getItem("polyth.personal-coach.runSignal"), "off");
  } finally { await view.unmount(); }
});

test("a timed step that reaches zero counts as done; the next one waits paused and the end is announced", async () => {
  const plan = morning();
  const state = model.createRun(plan, dayKey, Date.now() - (240 * SEC - 300));
  const view = await mountRun(plan, { state });
  try {
    await wait(700);
    const c = view.container;
    assert.match(text(c.querySelector(".coach-run-kicker")), /Step 2 of 3/);
    assert.match(text(c.querySelector(".coach-run-live, .coach-run-sr")), /Step 2 of 3: Squats|Time's up/);
    assert.equal(c.querySelector('.coach-run-segs li[data-state="done"]') !== null, true);
  } finally { await view.unmount(); }
  const plan2 = model.buildPlan({ kind: "routine", id: "r1", title: "Focus", steps: [{ title: "A", minutes: 1 }, { title: "B", minutes: 1 }] });
  const second = await mountRun(plan2, { state: model.createRun(plan2, dayKey, Date.now() - (60 * SEC - 300)) });
  try {
    await wait(700);
    assert.ok(button(second.container, "Resume"), "step B waits for play");
    assert.equal(text(second.container.querySelector(".coach-run-sr")), "Step 2 of 2: B");
  } finally { await second.unmount(); }
});

test("counted step: reps, unit, rounds and pips; the check completes a round, then the step", async () => {
  const plan = morning();
  let state = model.createRun(plan, dayKey, Date.now());
  state = model.skip(plan, state, Date.now());
  const view = await mountRun(plan, { state });
  try {
    const c = view.container;
    assert.equal(text(c.querySelector(".coach-run-big")), "12");
    assert.equal(text(c.querySelector(".coach-run-count .coach-run-caption")), "reps");
    assert.equal(text(c.querySelector(".coach-run-rounds .coach-run-caption")), "Round 1 of 3");
    assert.equal(c.querySelectorAll(".coach-run-pips i").length, 3);
    assert.equal(button(c, "Add 30 seconds"), undefined, "no +30 s on a counted step");
    await click(button(c, "Done"));
    assert.equal(text(c.querySelector(".coach-run-rounds .coach-run-caption")), "Round 2 of 3");
    await click(button(c, "Done"));
    await click(button(c, "Done"));
    assert.match(text(c.querySelector(".coach-run-kicker")), /Step 3 of 3/);
    assert.equal(text(c.querySelector(".coach-run-next")), "Last step");
  } finally { await view.unmount(); }
});

test("action steps and a counted step with a unit (career): no timer, title large, the unit as the caption", async () => {
  const view = await mountRun(jobs());
  try {
    const c = view.container;
    assert.equal(text(c.querySelector(".coach-run-step-title")), "Review new openings");
    assert.equal(c.querySelector(".coach-run-dial"), null);
    await click(button(c, "Done"));
    assert.equal(text(c.querySelector(".coach-run-big")), "2");
    assert.equal(text(c.querySelector(".coach-run-count .coach-run-caption")), "applications");
    assert.equal(c.querySelector(".coach-run-rounds"), null, "no rounds without sets");
    assert.equal(text(c.querySelector(".coach-run-next")), "Next: Write to someone in the field");
  } finally { await view.unmount(); }
});

test("previous and skip move between steps without marking them done", async () => {
  const view = await mountRun(morning());
  try {
    const c = view.container;
    await click(button(c, "Next step"));
    assert.match(text(c.querySelector(".coach-run-kicker")), /Step 2 of 3/);
    assert.equal(c.querySelectorAll('.coach-run-segs li[data-state="done"]').length, 0);
    await click(button(c, "Previous step"));
    assert.match(text(c.querySelector(".coach-run-kicker")), /Step 1 of 3/);
  } finally { await view.unmount(); }
});

test("keyboard: Space toggles the timer, arrows move, Esc starts the stop flow; typing in a field is left alone", async () => {
  const view = await mountRun(morning());
  try {
    const c = view.container;
    await key(" ");
    assert.ok(button(c, "Resume"));
    await key(" ");
    assert.ok(button(c, "Pause"));
    await key("ArrowRight");
    assert.match(text(c.querySelector(".coach-run-kicker")), /Step 2 of 3/);
    await key("ArrowLeft");
    assert.match(text(c.querySelector(".coach-run-kicker")), /Step 1 of 3/);
    const field = document.createElement("input");
    document.body.appendChild(field);
    await key("ArrowRight", field);
    assert.match(text(c.querySelector(".coach-run-kicker")), /Step 1 of 3/, "a text field keeps its keys");
    field.remove();
    await key("Escape");
    assert.equal(view.exits.length, 1, "under 30 s and nothing done: Esc just leaves");
  } finally { await view.unmount(); }
});

test("✕: under 30 s with nothing done discards the run", async () => {
  const view = await mountRun(morning());
  try {
    await click(button(view.container, "Stop"));
    assert.deepEqual(view.exits, ["discarded"]);
    assert.equal(stored(), null);
    assert.equal(view.calls.length, 0);
  } finally { await view.unmount(); }
});

function oldRun(plan: ReturnType<typeof morning>, doneSteps = 1) {
  let state = model.createRun(plan, dayKey, Date.now() - 8 * 60 * SEC);
  for (let i = 0; i < doneSteps; i++) state = model.tickPrimary(plan, model.skip(plan, state, Date.now() - 7 * 60 * SEC), Date.now());
  return state;
}

test("✕ after work: a routine gets the stop sheet — record as partly done, continue later, back", async () => {
  const plan = morning();
  let state = model.createRun(plan, dayKey, Date.now() - 9 * 60 * SEC);
  state = model.expire(plan, state, Date.now() - 5 * 60 * SEC).state;
  state = model.play(state, Date.now() - 100);
  const view = await mountRun(plan, { state });
  try {
    const c = view.container;
    await click(button(c, "Stop"));
    assert.equal(text(c.querySelector(".coach-sheet-title, .coach-sheet") ).includes("1 of 3 steps"), true);
    assert.ok(button(c, /Record as partly done/) && button(c, /Continue later/) && button(c, "Back to it"));
    await click(button(c, "Back to it"));
    assert.equal(c.querySelector(".coach-run-sheet"), null);
    await click(button(c, "Stop"));
    await click(button(c, /Record as partly done/));
    await settle();
    const post = view.calls.find((x) => x.path.endsWith("/results"))!;
    assert.equal(post.body!.outcome, "partial");
    assert.equal(post.body!.stepsDone, 1);
    assert.equal(post.body!.stepsTotal, 3);
    assert.match(text(c.querySelector(".coach-run--finish")), /Partly · 1 of 3/);
    assert.match(text(c.querySelector(".coach-run-finish-title")), /Recorded/);
  } finally { await view.unmount(); }
});

test("✕ → Continue later keeps the local run; a commitment's sheet has no partial row", async () => {
  const plan = morning();
  const view = await mountRun(plan, { state: oldRun(plan) });
  try {
    await click(button(view.container, "Stop"));
    await click(button(view.container, /Continue later/));
    assert.deepEqual(view.exits, ["later"]);
    const kept = JSON.parse(stored()!);
    assert.equal(kept.runningSince, null, "saved paused");
    assert.equal(view.calls.length, 0, "nothing recorded");
  } finally { await view.unmount(); }
  const task = jobs();
  const second = await mountRun(task, { state: oldRun(task as never) });
  try {
    await click(button(second.container, "Stop"));
    assert.equal(button(second.container, /Record as partly done/), undefined);
    assert.ok(button(second.container, /Continue later/));
  } finally { await second.unmount(); }
});

test("outcomes: easy version → easy; a commitment is always done; Mark as done records everything done", async () => {
  const plan = morning();
  const view = await mountRun(plan);
  try {
    await click(button(view.container, "Easy version · 8 min"));
    assert.equal(view.container.querySelector(".coach-run-segs"), null, "a single-step run hides segments");
    assert.equal(view.container.querySelector(".coach-run-kicker"), null);
    await click(button(view.container, "Mark as done"));
    await settle();
    assert.equal(view.calls.find((x) => x.path.endsWith("/results"))!.body!.outcome, "easy");
    assert.match(text(view.container.querySelector(".coach-run-pill")), /Easy version/);
  } finally { await view.unmount(); }
  const task = jobs();
  const second = await mountRun(task);
  try {
    await click(button(second.container, "Next step"));
    await click(button(second.container, "Mark as done"));
    await settle();
    const post = second.calls.find((x) => x.path.endsWith("/results"))!.body!;
    assert.deepEqual([post.kind, post.outcome, post.stepsDone, post.stepsTotal], ["commitment", "done", 3, 3]);
  } finally { await second.unmount(); }
});

test("a failed save keeps the run and offers Try again; success clears the local run", async () => {
  const plan = morning();
  let fail = true;
  const view = await mountRun(plan, { server: { post: () => fail ? new Error("offline") : reply() } });
  try {
    await click(button(view.container, "Mark as done"));
    await settle();
    assert.match(text(view.container.querySelector('[role="alert"]')), /Couldn't save\. Your progress is kept on this device\./);
    assert.ok(stored(), "the local run is still there");
    assert.equal(view.container.querySelector(".coach-run-headline"), null, "never fake success");
    fail = false;
    await click(button(view.container, "Try again"));
    await settle();
    assert.equal(stored(), null);
    assert.ok(view.container.querySelector(".coach-run-headline"));
    assert.equal(view.calls.filter((x) => x.path.endsWith("/results")).length, 2);
  } finally { await view.unmount(); }
});

test("finish: headline copy for a few server headlines, feel chips PATCH, undo DELETEs", async () => {
  const plan = morning();
  const view = await mountRun(plan, {
    server: {
      post: () => reply({ reply: { headline: { kind: "better", value: 7.5, previous: 7, unit: "h" } } }),
      patch: (body) => reply({}, { feel: body.feel ?? undefined }),
    },
  });
  try {
    const c = view.container;
    await click(button(c, "Mark as done"));
    await settle();
    assert.equal(text(c.querySelector(".coach-run-headline")), "Better than last time: 7.5 h (was 7 h).");
    await click(button(c, "OK"));
    await settle();
    const patch = view.calls.find((x) => x.method === "PATCH")!;
    assert.match(patch.path, /\/results\/res1$/);
    assert.deepEqual(patch.body, { feel: "ok" });
    assert.equal(button(c, "OK")!.getAttribute("aria-pressed"), "true");
    await click(button(c, "Undo the mark"));
    await settle();
    assert.ok(view.calls.some((x) => x.method === "DELETE" && x.path.endsWith("/results/res1")));
    assert.deepEqual(view.exits, ["undone"]);
    assert.equal(view.calls.filter((x) => x.path.includes("/measure")).length, 0);
  } finally { await view.unmount(); }
});

const field = (over: Record<string, unknown> = {}) => ({ goalId: "g1", label: "Hours of sleep", unit: "h", baseline: 6, target: 7.5, expanded: false, ...over });

test("measure row: collapsed text button, decimal input with either separator, stepper by 0.1, debounced PATCH, Remove clears", async () => {
  const view = await mountRun(morning(), {
    server: {
      post: () => reply({}, { measureField: field({ last: 7 }) }),
      patch: (body) => reply({}, { measureField: field({ last: 7 }), ...(body.measureValue === null ? {} : { measure: { goalId: "g1", label: "Hours of sleep", unit: "h", value: body.measureValue, entryId: "e1" } }) }),
    },
  });
  try {
    const c = view.container;
    await click(button(c, "Mark as done"));
    await settle();
    assert.equal(c.querySelector(".coach-run-measure"), null);
    await click(button(c, "+ Record: Hours of sleep"));
    const input = c.querySelector<HTMLInputElement>(".coach-run-input")!;
    assert.equal(input.value, "7");
    assert.match(text(c.querySelector(".coach-run-measure")), /last time 7/);
    await type(input, "7,5");
    await wait(750);
    const first = view.calls.filter((x) => x.method === "PATCH");
    assert.equal(first.length, 1, "debounced: one PATCH for the typing");
    assert.deepEqual(first[0]!.body, { measureValue: 7.5 });
    await click(button(c, "Increase"));
    await wait(750);
    assert.deepEqual(view.calls.filter((x) => x.method === "PATCH").at(-1)!.body, { measureValue: 7.6 });
    await click(button(c, "Remove"));
    await settle();
    assert.deepEqual(view.calls.filter((x) => x.method === "PATCH").at(-1)!.body, { measureValue: null });
    assert.equal(c.querySelector(".coach-run-measure"), null, "collapsed again");
  } finally { await view.unmount(); }
});

test("measure that was recorded last time starts expanded; a lower-is-better goal shows start and goal when there is no last value", async () => {
  const view = await mountRun(morning(), { server: { post: () => reply({}, { measureField: field({ label: "Weight", unit: "kg", baseline: 92, target: 85, expanded: true }) }) } });
  try {
    await click(button(view.container, "Mark as done"));
    await settle();
    assert.equal(view.container.querySelector<HTMLInputElement>(".coach-run-input")!.value, "92");
    assert.match(text(view.container.querySelector(".coach-run-measure")), /start 92 · goal 85/);
    await click(button(view.container, "Decrease"));
    await wait(750);
    assert.deepEqual(view.calls.filter((x) => x.method === "PATCH").at(-1)!.body, { measureValue: 91 });
  } finally { await view.unmount(); }
});

test("note: saved on blur only when it changed; empty clears", async () => {
  const view = await mountRun(morning());
  try {
    const c = view.container;
    await click(button(c, "Mark as done"));
    await settle();
    const area = c.querySelector<HTMLTextAreaElement>("textarea")!;
    assert.equal(area.getAttribute("placeholder"), "What worked or got in the way? (optional)");
    await act(async () => { area.dispatchEvent(new Event("blur", { bubbles: true })); });
    assert.equal(view.calls.some((x) => x.method === "PATCH"), false);
    await type(area, "  Too tired after work ");
    await act(async () => { area.dispatchEvent(new Event("focusout", { bubbles: true })); area.blur(); });
    await settle();
    assert.deepEqual(view.calls.filter((x) => x.method === "PATCH").at(-1)?.body, { note: "Too tired after work" });
  } finally { await view.unmount(); }
});

const offer = { direction: "up" as const, reason: "okThrice" as const, stepIndex: 1, title: "Squats", from: { reps: 12, sets: 3 }, to: { reps: 14, sets: 3 } };

test("coach card: appears only with an offer; accept and decline call the offer route and confirm", async () => {
  const none = await mountRun(morning());
  try {
    await click(button(none.container, "Mark as done"));
    await settle();
    assert.equal(none.container.querySelector(".coach-run-coach"), null);
  } finally { await none.unmount(); }
  const view = await mountRun(morning(), {
    server: {
      post: () => reply({ reply: { headline: { kind: "first" }, offer } }),
      offer: (body) => reply({}, { offerState: body.accept ? "accepted" : "declined" }),
    },
  });
  try {
    const c = view.container;
    await click(button(c, "Mark as done"));
    await settle();
    assert.match(text(c.querySelector(".coach-run-coach")), /“OK” three times this week\. Try Squats: 3 × 14 instead of 3 × 12\?/);
    await click(button(c, "Yes, add it"));
    await settle();
    const call = view.calls.find((x) => x.path.endsWith("/offer"))!;
    assert.deepEqual(call.body, { accept: true, stepIndex: 1, to: { reps: 14, sets: 3 } });
    assert.equal(text(c.querySelector(".coach-run-coach p")), "Done: Squats is 3 × 14 from next time.");
  } finally { await view.unmount(); }
  const declined = await mountRun(morning(), {
    server: { post: () => reply({ reply: { headline: { kind: "first" }, offer: { ...offer, direction: "down", reason: "hardTwice" } } }) },
  });
  try {
    await click(button(declined.container, "Mark as done"));
    await settle();
    assert.match(text(declined.container.querySelector(".coach-run-coach")), /Make Squats 3 × 14 for now\? Less, but regularly\./);
    await click(button(declined.container, "Not yet"));
    await settle();
    assert.deepEqual(declined.calls.find((x) => x.path.endsWith("/offer"))!.body, { accept: false });
    assert.equal(text(declined.container.querySelector(".coach-run-coach p")), "OK. I'll ask again in a week.");
  } finally { await declined.unmount(); }
});

test("offer-changed (409): the fresh suggestion is shown with a line saying so", async () => {
  let asked = 0;
  const changed = { ...offer, to: { reps: 15, sets: 3 } };
  const view = await mountRun(morning(), {
    server: {
      post: () => reply({ reply: { headline: { kind: "first" }, offer } }),
      offer: () => Object.assign(new Error("offer-changed"), { status: 409 }),
      patch: () => { asked++; return reply({ reply: { headline: { kind: "first" }, offer: changed } }); },
    },
  });
  try {
    await click(button(view.container, "Mark as done"));
    await settle();
    await click(button(view.container, "Yes, add it"));
    await settle();
    assert.equal(asked, 1);
    assert.match(text(view.container.querySelector(".coach-run-coach")), /3 × 15 instead of 3 × 12/);
    assert.match(text(view.container), /The plan changed meanwhile\. Here's the fresh suggestion\./);
  } finally { await view.unmount(); }
});

test("routines get the seven-day strip from the response; a commitment gets none", async () => {
  const week = ["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16"].map((date, i) => ({ date, state: (["done", "partial", "easy", "missed", "rest", "done", "open"] as const)[i]! }));
  const view = await mountRun(morning(), { server: { post: () => reply({ week }) } });
  try {
    await click(button(view.container, "Mark as done"));
    await settle();
    assert.equal(view.container.querySelectorAll(".coach-week-cell").length, 7);
    assert.equal(view.container.querySelectorAll('.coach-week-cell[data-status="done"]').length, 3, "an easy day is a day done");
  } finally { await view.unmount(); }
  const task = await mountRun(jobs());
  try {
    await click(button(task.container, "Mark as done"));
    await settle();
    assert.equal(task.container.querySelector(".coach-week"), null);
  } finally { await task.unmount(); }
});

test("Done closes; Talk it over hands a short summary to the composer", async () => {
  const view = await mountRun(morning(), { server: { patch: (body) => reply({}, { feel: body.feel }) } });
  try {
    await click(button(view.container, "Mark as done"));
    await settle();
    await click(button(view.container, "Hard"));
    await settle();
    await click(button(view.container, "Talk it over with your coach"));
    assert.equal(view.discussed.length, 1);
    assert.match(view.discussed[0]!, /Morning routine/);
    assert.match(view.discussed[0]!, /It felt: Hard\./);
    assert.deepEqual(view.exits, ["closed"]);
  } finally { await view.unmount(); }
  const second = await mountRun(morning());
  try {
    await click(button(second.container, "Mark as done"));
    await settle();
    await click(button(second.container.querySelector(".coach-run-finish-actions")!, "Done"));
    assert.deepEqual(second.exits, ["closed"]);
  } finally { await second.unmount(); }
});

test("a run handed in finished (Done on the Next-up card) is recorded at once with no steps and no time", async () => {
  const plan = model.buildPlan({ kind: "routine", id: "r9", title: "Sleep by 23:00" });
  const done = model.markAllDone(plan, model.createRun(plan, dayKey, Date.now()), Date.now());
  const view = await mountRun(plan, { state: done, finish: "done" });
  try {
    const post = view.calls.find((x) => x.path.endsWith("/results"))!;
    assert.deepEqual([post.body!.kind, post.body!.id, post.body!.outcome, post.body!.stepsTotal], ["routine", "r9", "done", undefined]);
    assert.match(text(view.container.querySelector(".coach-run-pill")), /Done/);
  } finally { await view.unmount(); }
});

// ---- Next-up matrix, through the real workspace --------------------------------------------------------------------

const STEPS = [{ title: "Neck", minutes: 4 }, { title: "Shoulder blades", minutes: 4 }, { title: "Squats", sets: 3, reps: 12 }, { title: "Plank", minutes: 3 }];
const routine = (over: Record<string, unknown> = {}) => ({
  routine: { id: "r1", title: "Morning routine", cadence: { kind: "daily" as const }, status: "active" as const, preferredMinuteOfDay: 7 * 60, ...over },
  dateKey: dayKey,
});
async function mountDay(routines: CoachHomeDto["today"]["routines"], open: CoachHomeDto["today"]["actions"] = []) {
  const calls: Call[] = [];
  const home = (): CoachHomeDto => ({
    revision: 1, date: dayKey,
    profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: "complete", updatedAt: 1 },
    today: { actions: open, total: open.length, routines, done: [], count: { done: 0, total: open.length + routines.length } },
    attention: { overdue: [], overdueTotal: 0, overloaded: false }, upcoming: { items: [], total: 0 },
    activeGoals: [], activeGoalTotal: 0, suggestionCount: 0, reviewDue: false,
  });
  const route = async (method: string, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    const [bare] = path.split("?");
    if (bare === "/api/personal-coach/home") return home();
    if (bare === "/api/personal-coach/proposals") return { proposals: [] };
    if (bare === "/api/personal-coach/conversations") return { today: dayKey, conversations: [{ sessionId: "s1", kind: "day", dayKey, title: "Today", updatedAt: 1, busy: false }] };
    if (bare === "/api/personal-coach/results") return reply({}, { kind: body!.kind, itemId: body!.id, outcome: body!.outcome });
    return {};
  };
  const transport = { get: (p: string) => route("GET", p), post: (p: string, b?: unknown) => route("POST", p, b as never), put: (p: string, b?: unknown) => route("PUT", p, b as never), patch: (p: string, b?: unknown) => route("PATCH", p, b as never), delete: (p: string) => route("DELETE", p) };
  const api = createCoachJourneyApi(createCoachApi("p1", transport as never), "p1", transport as never);
  const client = createCoachClient({ api, openSession: async () => {}, friendlyError: (a, c) => `${a}: ${(c as Error).message}` });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(h(CoachWorkspace as never, { api, client, ui, friendlyError: (a: string) => a, openSettings: () => {} } as never)); });
  await settle();
  return { container, calls, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const nextCard = (c: ParentNode) => c.querySelector(".coach-next")!;
const labels = (c: ParentNode) => [...c.querySelectorAll(".coach-next-actions button")].filter((b) => !b.hasAttribute("data-entry")).map((b) => text(b) || b.getAttribute("aria-label")).filter((l) => l && l !== "More options");

test("Next-up matrix: runnable → Start / Easy / Done; not runnable → Done (and Easy); paused run → Continue / Done", async () => {
  localStorage.clear();
  const runnable = await mountDay([routine({ minutes: 20, steps: STEPS, easy: { minutes: 8, summary: "Neck" } }) as never]);
  try {
    assert.deepEqual(labels(nextCard(runnable.container)), ["Start", "Easy · 8 min"]);
    assert.ok(nextCard(runnable.container).querySelector('[data-entry="done"]'), "Done lives in the menu next to a Start");
  } finally { await runnable.unmount(); }
  const minutesOnly = await mountDay([routine({ minutes: 15 }) as never]);
  try { assert.deepEqual(labels(nextCard(minutesOnly.container)), ["Start"]); } finally { await minutesOnly.unmount(); }
  const sleep = await mountDay([routine({ title: "Sleep by 23:00", easy: { minutes: 5, summary: "Wind down" } }) as never]);
  try { assert.deepEqual(labels(nextCard(sleep.container)), ["Done", "Easy · 5 min"]); } finally { await sleep.unmount(); }
  const plain = await mountDay([], [{ id: "t1", title: "Call the bank", status: "open", plannedFor: NOW } as never]);
  try {
    assert.deepEqual(labels(nextCard(plain.container)), ["Done"], "nothing to run: Done stays the one filled action");
    assert.ok(nextCard(plain.container).querySelector('[data-entry="later"]'), "tasks keep Later, in the menu");
    assert.equal(nextCard(plain.container).querySelector('[data-entry="done"]'), null, "Done is not repeated in the menu");
  } finally { await plain.unmount(); }
});

test("Next-up: Start opens the run; Continue later brings «Continue · step n of total», and the saved step is where it resumes", async () => {
  localStorage.clear();
  const view = await mountDay([routine({ minutes: 20, steps: STEPS, easy: { minutes: 8, summary: "Neck" } }) as never]);
  try {
    await click(button(nextCard(view.container), "Start"));
    assert.ok(view.container.querySelector(".coach-run"));
    assert.equal(view.container.querySelector(".coach-words"), null, "the run replaces the views and the dock");
    assert.equal(view.container.querySelector(".coach-dock"), null);
    assert.match(text(view.container.querySelector(".coach-run-kicker")), /Step 1 of 4/);
    await click(button(view.container, "Next step"));
    // A run that is more than 30 s old and not trivial: fake it through storage, then stop.
    const saved = JSON.parse(stored()!);
    saved.done = [true, false, false, false]; saved.activeMs = 120 * SEC; saved.index = 1;
    localStorage.setItem(model.runKey("p1"), JSON.stringify(saved));
  } finally { await view.unmount(); }
  const again = await mountDay([routine({ minutes: 20, steps: STEPS, easy: { minutes: 8, summary: "Neck" } }) as never]);
  try {
    assert.deepEqual(labels(nextCard(again.container)), ["Continue · step 2 of 4"], "easy is hidden while a run is paused");
    await click(button(nextCard(again.container), /Continue · step 2 of 4/));
    assert.match(text(again.container.querySelector(".coach-run-kicker")), /Step 2 of 4/);
    assert.ok(button(again.container, "Resume"), "a timed step comes back paused");
  } finally { await again.unmount(); }
});

test("a paused run is dropped when its steps changed", async () => {
  localStorage.clear();
  const first = model.buildPlan({ kind: "routine", id: "r1", title: "Morning routine", steps: STEPS, minutes: 20 });
  const state = model.pause(model.createRun(first, dayKey, Date.now() - 100 * SEC), Date.now());
  model.saveRun("p1", state, Date.now());
  const changed = await mountDay([routine({ minutes: 20, steps: [{ title: "Neck", minutes: 6 }] }) as never]);
  try {
    assert.deepEqual(labels(nextCard(changed.container)), ["Start"]);
    assert.equal(stored(), null);
  } finally { await changed.unmount(); }
});
