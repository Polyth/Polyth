// The beginning on the page: it begins once, says what is going on, and the plan is one entry with one button.
import test from "node:test";
import assert from "node:assert/strict";
import { act, StrictMode } from "react";
import { click, create, mount, named, settle, text, ui } from "./pagesFake.ts";

const { useBeginning } = await import("../widgets/beginning.tsx");
const { PlanEntry } = await import("../widgets/beginning/PlanEntry.tsx");
const { answersLine } = await import("../widgets/talkApi.ts");
const { CoachStreamProvider } = await import("../widgets/stream/context.ts");
const { StandingProvider } = await import("../../standing-chat/widgets/context.ts");
const { standingLabels } = await import("../../standing-chat/src/labels.ts");

/** A value that tells of its changes, as the client and the stream do. */
function kept<T extends object>(first: T) {
  let now = first;
  const heard = new Set<() => void>();
  return {
    get: () => now, subscribe: (listener: () => void) => { heard.add(listener); return () => heard.delete(listener); },
    set: (next: Partial<T>) => act(async () => { now = { ...now, ...next }; for (const listener of [...heard]) listener(); }),
  };
}
const home = (onboardingState: string) => ({ profile: { onboardingState }, revision: Math.random() });
const said = (step: string, at = 1) => ({ id: `line:${step}`, kind: "them", at, text: step, data: { line: step, step } });

function world(onboarding?: string) {
  const day = kept<{ home?: object; thread?: string }>(onboarding ? { home: home(onboarding) } : {});
  const talk = kept<{ phase: string; today: string; entries: Map<string, unknown[]> }>({ phase: "ready", today: "2026-12-21", entries: new Map() });
  const log: string[] = [];
  const state = { down: false, shown: undefined as unknown };
  const client = { getSnapshot: day.get, subscribe: day.subscribe, ensureLoaded: async () => {}, refresh: async () => { log.push("refresh"); }, noteThread: (id: string) => { log.push(`thread ${id}`); void day.set({ thread: id }); } };
  const stream = { getState: talk.get, subscribe: talk.subscribe, refresh: async () => {} };
  const api = { talk: { begin: async () => { log.push("begin"); if (state.down) throw new Error("offline"); return { id: "line:1", day: "2026-12-21" }; } }, thread: async () => ({ sessionId: "s1" }) };
  const Probe = () => { state.shown = useBeginning({ entry: { api, client, stream } as never, stream: stream as never }); return null; };
  return { day, talk, log, state, client, begun: () => log.filter((what) => what === "begin").length, open: () => mount(create(StrictMode, { children: create(Probe, {}) })) };
}
test("it begins once, however often the page is drawn and opened, and begins again after everything was forgotten", async () => {
  const one = world("new");
  let page = await one.open();
  assert.equal(one.begun(), 1);
  assert.deepEqual(one.state.shown, { active: true, status: "Getting to know you" });
  await one.day.set({ home: home("new") });
  await one.day.set({ home: home("started") });
  await page.unmount();
  page = await one.open();
  await one.day.set({ home: home("started") });
  assert.equal(one.begun(), 1);
  await one.talk.set({ today: "2026-12-22" }); await settle();
  assert.equal(one.begun(), 2, "a new day asks again");
  await one.day.set({ home: home("new") }); await settle();
  assert.equal(one.begun(), 3);
  await one.day.set({ home: home("complete") });
  assert.deepEqual(one.state.shown, { active: false });
  await one.day.set({ home: home("new") }); await settle();
  assert.equal(one.begun(), 4);
  await page.unmount();
});

test("nothing is begun before the day and the conversation are read, nor when the plan is agreed", async () => {
  const unread = world();
  const page = await unread.open();
  assert.deepEqual(unread.state.shown, { active: false });
  await unread.talk.set({ phase: "loading" });
  await unread.day.set({ home: home("new") });
  assert.equal(unread.begun(), 0);
  await unread.talk.set({ phase: "ready" }); await settle();
  assert.equal(unread.begun(), 1);
  await page.unmount();
  const done = world("complete");
  const other = await done.open();
  assert.equal(done.begun(), 0);
  await other.unmount();
});

test("a beginning that did not go through is tried again at the next reading", async () => {
  const one = world("new");
  one.state.down = true;
  const page = await one.open();
  const tried = one.begun();
  assert.equal(tried >= 1, true);
  one.state.down = false;
  await one.day.set({ home: home("new") }); await settle();
  assert.equal(one.begun(), tried + 1);
  await one.day.set({ home: home("started") }); await settle();
  assert.equal(one.begun(), tried + 1);
  await page.unmount();
});

test("once the plan is promised the page knows what the coach is at, also when the chat was opened only for it", async () => {
  const one = world("started");
  const page = await one.open();
  const say = async (...entries: object[]) => { await one.talk.set({ entries: new Map([["2026-12-21", entries]]) }); await settle(); };
  assert.deepEqual(one.state.shown, { active: true, status: "Getting to know you" });
  await say(said("hour"), said("plan", 2));
  assert.ok(one.log.includes("thread s1"));
  assert.deepEqual(one.state.shown, { active: true, status: "Getting to know you", doing: "Making the plan" });
  await say(said("plan", 2), { id: "m1", kind: "them", at: 3, text: "Which days suit you?" });
  assert.deepEqual(one.state.shown, { active: true, status: "Getting to know you" }, "it asked instead");
  await page.unmount();
});

const PLAN = {
  state: "waiting", goal: { title: "Walk 10 km", targetAt: Date.parse("2027-03-10T12:00:00Z") }, proposalIds: ["g", "r"],
  practices: [{ title: "Balance", cadence: { kind: "daily" }, minutesOfDay: 480, minutes: 5 }, { title: "Flat walk", cadence: { kind: "weekly", days: [2, 4, 0] }, minutes: 15 }],
  also: ["Buy shoes"],
};
async function plan(data: object, start: (ids: string[]) => Promise<unknown> = async () => ({ id: "line:9", day: "2026-12-21" })) {
  const one = world("started");
  await one.day.set({ thread: "s1" });
  const log: unknown[] = [];
  const page = await mount(create(StandingProvider, { value: { labels: standingLabels("en", "UTC", "2026-12-21"), compose: (draft: unknown) => log.push(["compose", draft]) }, children:
    create(CoachStreamProvider, { value: { ui, client: one.client, api: { talk: { start: (ids: string[]) => { log.push(["start", ids]); return start(ids); } } }, day: { timeZone: "UTC", today: "2026-12-21" }, toLine: (line: Promise<unknown>) => { void line.then((to) => log.push(["line", to])); }, openGoal: () => log.push(["path"]) }, children:
      create(PlanEntry, { entry: { id: "plan:g", kind: "plan", at: 1, text: "", data } }) }) }));
  return { ...page, log };
}

test("the plan shows its goal, days, hours and minutes, and starts once", async () => {
  let go = (_: unknown): void => {};
  const page = await plan(PLAN, () => new Promise((done) => { go = done; }));
  const words = text(page.root);
  assert.match(words, /Walk 10 km by .*March 10/);
  assert.match(words, /Balance.*5 min/); assert.match(words, /Tuesday, Thursday, Sunday/); assert.match(words, /Buy shoes/);
  const button = named(page.root, "Start the plan") as HTMLButtonElement;
  await click(button); await click(button);
  assert.equal(button.disabled, true);
  go({ id: "line:9", day: "2026-12-21" }); await settle();
  assert.deepEqual(page.log, [["start", ["g", "r"]], ["line", { id: "line:9", day: "2026-12-21" }]]);
  await page.unmount();
});

test("change gives the word to the person; a start that failed is said there and can be pressed again", async () => {
  const page = await plan(PLAN, async () => { throw new Error("offline"); });
  await click(named(page.root, "Change"));
  assert.deepEqual(page.log, [["compose", { hint: "What should change in the plan?" }]]);
  await click(named(page.root, "Start the plan"));
  assert.ok(page.root.querySelector(".standing-mishap"));
  assert.equal((named(page.root, "Start the plan") as HTMLButtonElement).disabled, false);
  assert.equal(page.log.some((entry) => (entry as unknown[])[0] === "line"), false);
  await page.unmount();
});

test("a plan still being made or changed cannot be started; a started one leads to the path", async () => {
  const page = await plan({ ...PLAN, making: true });
  assert.equal((named(page.root, "Start the plan") as HTMLButtonElement).disabled, true);
  await page.unmount();
  const today = await plan({ ...PLAN, state: "started", startedAt: Date.parse("2026-12-21T09:00:00Z") });
  assert.match(text(today.root), /Started today/);
  assert.throws(() => named(today.root, "Start the plan"));
  await click(named(today.root, "Open Path"));
  assert.deepEqual(today.log, [["path"]]);
  await today.unmount();
  const earlier = await plan({ ...PLAN, state: "started", startedAt: Date.parse("2026-12-19T09:00:00Z") });
  assert.match(text(earlier.root), /Started .*December 19/);
  await earlier.unmount();
});

test("own words answer only a line that takes them; a question and a long talk go to the coach", () => {
  const line = { line: "l1", own: true };
  assert.equal(answersLine(line, " Swim 1 km "), true);
  for (const words of ["", "  ", "Can I swim?", "Можна плавати? ", "x".repeat(301)]) assert.equal(answersLine(line, words), false, words);
  for (const data of [undefined, null, { line: "l1" }, { own: true }]) assert.equal(answersLine(data, "Swim"), false);
});
