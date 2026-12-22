// Про мене mounted for real: everything the coach knows, corrected and taken back; and the note for a doctor.
import test from "node:test";
import assert from "node:assert/strict";
import type { CoachAboutDto, CoachAboutFactDto, CoachAboutTopic } from "../widgets/aboutApi.ts";
import { asked, click, create, mount, named, press, settle, text, write } from "./pagesFake.ts";

const { AboutPage } = await import("../widgets/AboutPage.tsx");
const { createCoachClient } = await import("../widgets/store.ts");
const { ABOUT_ORDER, aboutParts, doctorLabels, doctorNote } = await import("../widgets/aboutModel.ts");
const { COACH_ABOUT_TOPICS, COACH_ABOUT_GUARD_TOPICS } = await import("../src/about.ts");

const TODAY = "2026-12-15";
const at = (day: string): number => Date.parse(`${day}T12:00:00Z`);
const fact = (id: string, topic: CoachAboutTopic, words: string, day: string, over: Partial<CoachAboutFactDto> = {}): CoachAboutFactDto => ({ id, topic, text: words, state: "now", source: "talk", createdAt: at(day), updatedAt: at(day), ...over });
const rich = (): CoachAboutFactDto[] => [
  fact("f1", "injuries", "The right knee hurts in jumps", "2026-11-03", { since: "for years", avoid: "I choose flat ground" }),
  fact("f2", "limits", "No descents", "2026-12-14"),
  fact("f3", "sleep", "Asleep after midnight", "2026-12-01"),
  fact("f4", "resources", "A mat", "2026-10-20", { source: "person" }),
  fact("f5", "medicines", "Ibuprofen when it swells", "2026-12-13", { state: "asked" }),
  fact("f6", "injuries", "A sprained ankle", "2026-10-22", { state: "past" }),
];
const closed: Partial<Record<CoachAboutTopic, "nothing" | "never">> = { allergies: "nothing", food: "never" };
const dto = (facts: CoachAboutFactDto[], shut: typeof closed, keepSensitive: CoachAboutDto["keepSensitive"] = "ask"): CoachAboutDto => ({
  keepSensitive, topics: COACH_ABOUT_TOPICS.map((topic) => { const own = facts.filter((one) => one.topic === topic); return { topic, guard: (COACH_ABOUT_GUARD_TOPICS as readonly string[]).includes(topic), facts: own, state: own.length ? "known" : shut[topic] ?? "open" }; }),
});

async function open({ facts = rich(), shut = { ...closed }, held = false, fail = [] as string[] } = {}) {
  let keep: CoachAboutDto["keepSensitive"] = "ask"; let made = 0;
  const failing = new Set(fail);
  const calls: Array<[string, ...unknown[]]> = [];
  const call = <T,>(name: string, run: (...args: never[]) => T) => async (...args: unknown[]): Promise<T> => { calls.push([name, ...args]); if (failing.has(name)) throw new Error("offline"); return structuredClone(run(...args as never[])); };
  const find = (id: string): CoachAboutFactDto => facts.find((one) => one.id === id)!;
  const drop = (id: string): void => { facts.splice(facts.indexOf(find(id)), 1); };
  const api = {
    projectId: "p1", commitments: call("commitments", () => []),
    home: call("home", () => ({ revision: 1, date: TODAY, profile: { timeZone: "UTC" }, today: { actions: [], total: 0, routines: [{ routine: { id: "r1", title: "Steps" }, dateKey: TODAY, }] }, held: held ? [{ id: "r1", title: "Steps", reason: "The knee pulls.", since: 1, scope: "until_better", reviewOn: "2099-01-05" }] : [], upcoming: { items: [], total: 0 }, attention: { overdue: [] }, activeGoals: [] })),
    about: {
      read: call("read", () => dto(facts, shut, keep)),
      add: call("add", (input: { topic: CoachAboutTopic; text: string }) => { const next = fact(`n${made += 1}`, input.topic, input.text, TODAY, { source: "person", ...input }); facts.push(next); delete shut[input.topic]; return next; }),
      restore: call("restore", (gone: ReturnType<typeof fact>) => { facts.push(gone); return gone; }),
      edit: call("edit", (id: string, patch: object) => Object.assign(find(id), patch)), forget: call("forget", drop),
      answer: call("answer", (id: string, { keep: yes }: { keep: boolean }) => { if (yes) find(id).state = "now"; else drop(id); }),
      setTopic: call("setTopic", (topic: CoachAboutTopic) => { delete shut[topic]; }), choose: call("choose", (next: "ask" | "always") => { keep = next; }),
    },
  };
  const client = createCoachClient({ api: api as never, openSession: async () => undefined, friendlyError: (action: string) => action } as never);
  const { log, props } = asked();
  const view = await mount(create(AboutPage, { ...props, api, client }));
  return {
    ...view, log, failing, all: () => text(view.root), line: (words: string) => named(view.root, new RegExp(words), "li"), made: (name: string) => calls.filter(([what]) => what === name).map(([, ...args]) => args),
    entry: (words: string, id: string) => click(named(view.root, new RegExp(words), "li").querySelector(`[data-entry="${id}"]`)!),
    topic: (name: string) => [...view.root.querySelectorAll(".standing-topic")].find((section) => text(section.querySelector("h2")) === name) ?? null,
  };
}

test("privacy first, then what is being protected, then the topics; every fact stands once", async () => {
  const page = await open();
  try {
    const all = page.all();
    assert.match(all, /^Your words stay on this computer or server/);
    assert.doesNotMatch(all, /handled by its rules/);
    await click(named(page.root, "What this means"));
    assert.match(page.all(), /handled by its rules/);
    const kept = text(page.topic("What we’re protecting now"));
    assert.ok(kept.indexOf("No descents") < kept.indexOf("The right knee"));
    assert.match(kept, /The right knee hurts in jumps, for years.*I choose flat ground.*Injuries and pain.*Noted November 3/);
    assert.match(text(page.topic("Sleep")), /Asleep after midnight/);
    for (const { text: words } of rich().filter(({ state }) => state !== "past")) assert.equal(page.all().split(words).length, 2, words);
    assert.doesNotMatch(page.all(), /sprained/);
    await click(named(page.root, "It has passed", ".standing-fold"));
    assert.match(page.all(), /A sprained ankle/);
  } finally { await page.unmount(); }
});

test("the date leads to the day it was said; what was written here by hand has no such day", async () => {
  const page = await open();
  try {
    await click(named(page.root, "Noted November 3"));
    assert.deepEqual(page.log.at(-1), ["open", { day: "2026-11-03" }]);
    assert.equal(page.line("A mat").querySelector(".standing-link"), null);
    assert.match(text(page.line("A mat")), /Noted October 20/);
  } finally { await page.unmount(); }
});

test("editing in place: Enter saves, an emptied field is emptied, Escape leaves it, a refusal keeps the words", async () => {
  const page = await open();
  const fields = (): HTMLTextAreaElement[] => [...page.root.querySelectorAll<HTMLTextAreaElement>(".coach-fact-form textarea, .coach-fact-form input")];
  try {
    await page.entry("right knee", "edit");
    assert.equal(document.activeElement, fields()[0]);
    assert.deepEqual(fields().map(({ value }) => value), ["The right knee hurts in jumps", "I choose flat ground", "for years"]);
    await write(fields()[0]!, "The knee hurts"); await write(fields()[1]!, ""); await press("Enter", fields()[0]!); await settle();
    assert.deepEqual(page.made("edit"), [["f1", { text: "The knee hurts", avoid: "", since: "for years" }]]);
    assert.match(document.activeElement!.getAttribute("aria-label")!, /The knee hurts/);
    assert.ok(page.log.some(([what]) => what === "changed"));
    await click(page.line("No descents").querySelector(".coach-fact-words")!);
    await write(fields()[0]!, "Something else"); await press("Escape", fields()[0]!); await settle();
    assert.equal(page.made("edit").length, 1);
    page.failing.add("edit");
    await page.entry("No descents", "edit"); await write(fields()[0]!, "No stairs"); await press("Enter", fields()[0]!); await settle();
    assert.equal(fields()[0]!.value, "No stairs");
    assert.ok(page.root.querySelector(".coach-fact-form .standing-mishap"));
  } finally { await page.unmount(); }
});

test("the keyboard goes back to the line whichever comes first, the browser's frame or the drawing", async () => {
  const real = globalThis.requestAnimationFrame;
  const frames = { early: (run: FrameRequestCallback) => { queueMicrotask(() => run(0)); return 1; }, never: () => 1 };
  for (const [name, frame] of Object.entries(frames)) {
    const page = await open();
    globalThis.requestAnimationFrame = frame;
    try {
      const field = () => page.root.querySelector<HTMLTextAreaElement>(".coach-fact-form textarea")!;
      for (const [key, words] of [["Enter", "The knee hurts"], ["Escape", "Something else"]] as const) {
        await page.entry("knee", "edit"); await write(field(), words); await press(key, field()); await settle();
        assert.ok(!field(), `${name}, ${key}: closed`);
        assert.match(document.activeElement?.getAttribute("aria-label") ?? "nowhere", /^The knee hurts/, `${name}, ${key}`);
      }
    } finally { globalThis.requestAnimationFrame = real; await page.unmount(); }
  }
});

test("forgotten: said plainly, the message stays, and it can come back; passed moves to what has passed", async () => {
  const page = await open();
  try {
    await page.entry("right knee", "forget");
    assert.deepEqual(page.made("forget"), [["f1"]]);
    assert.match(page.all(), /I no longer use this\. Your message stays in the conversation\./);
    assert.ok(page.all().indexOf("No descents") < page.all().indexOf("I no longer") && page.all().indexOf("I no longer") < page.all().indexOf("Ibuprofen"), "in the place of the words");
    await click(named(page.root, "Undo"));
    const back = page.made("restore")[0]?.[0] as { id: string; createdAt: number };
    assert.equal(back.id, "f1", "it returns as itself, with its own day");
    assert.ok(back.createdAt > 0);
    assert.deepEqual(page.made("add"), []);
    assert.doesNotMatch(page.all(), /no longer use/);
    await page.entry("A mat", "forget");
    assert.match(page.all(), /I no longer use this\./);
    assert.doesNotMatch(page.all(), /Your message stays/, "nothing was said about it in the conversation");
    await page.entry("Asleep after midnight", "past");
    assert.deepEqual(page.made("edit").at(-1), ["f3", { state: "past" }]);
    assert.equal(page.topic("Sleep"), null);
  } finally { await page.unmount(); }
});

test("may this be kept: yes keeps it, no lets it go", async () => {
  const yes = await open();
  try {
    await click(named(yes.line("Ibuprofen"), "Yes"));
    assert.deepEqual(yes.made("answer"), [["f5", { keep: true }]]);
    assert.ok(yes.line("Ibuprofen").querySelector('[data-entry="edit"]'));
  } finally { await yes.unmount(); }
  const no = await open();
  try {
    await click(named(no.line("Ibuprofen"), "No"));
    assert.deepEqual(no.made("answer"), [["f5", { keep: false }]]);
    assert.doesNotMatch(no.all(), /Ibuprofen/);
  } finally { await no.unmount(); }
});

test("untold topics are asked about in the conversation; closed ones are shown and can be opened again", async () => {
  const page = await open();
  try {
    await click(named(page.topic("Not discussed yet")!, /Energy/));
    assert.deepEqual(page.log.at(-1), ["ask", "energy"]);
    const shut = page.topic("I don’t ask")!;
    assert.match(text(shut), /Allergies.*Nothing of the kind.*Food.*As you asked/);
    await click(named(shut, /You may ask: Food/));
    assert.deepEqual(page.made("setTopic"), [["food", "open"]]);
    assert.match(text(page.topic("Not discussed yet")), /Food/);
  } finally { await page.unmount(); }
});

test("a held practice is only asked about, never let go here; the choice has two answers", async () => {
  const page = await open({ held: true });
  try {
    assert.match(text(page.line("^Steps")), /The knee pulls\. We will look at it again on .*January/);
    await click(named(page.root, /It is better now: Steps/));
    assert.deepEqual(page.log.at(-1), ["release", "r1"]);
    const choice = [...page.root.querySelectorAll(".coach-choice button")];
    assert.deepEqual(choice.map((button) => button.getAttribute("aria-pressed")), ["true", "false"]);
    await click(choice[1]!);
    assert.deepEqual(page.made("choose"), [["always"]]);
    assert.equal(page.root.querySelectorAll(".coach-choice button")[1]!.getAttribute("aria-pressed"), "true");
  } finally { await page.unmount(); }
});

test("by hand in any topic, also when nothing is known; and a failed read can be tried again", async () => {
  const page = await open({ facts: [], shut: {} });
  try {
    assert.match(page.all(), /I know nothing about you yet/);
    const menu = page.root.querySelector(".coach-about-add")!;
    assert.deepEqual([...menu.querySelectorAll("[data-entry]")].map((item) => item.getAttribute("data-entry")).sort(), [...COACH_ABOUT_TOPICS].sort());
    await click(menu.querySelector('[data-entry="sleep"]')!);
    await write(page.root.querySelector(".coach-fact-form textarea")!, "Up at six"); await press("Enter", page.root.querySelector(".coach-fact-form textarea")!); await settle();
    assert.deepEqual(page.made("add"), [[{ topic: "sleep", text: "Up at six" }]]);
    assert.match(text(page.topic("Sleep")), /Up at six/);
  } finally { await page.unmount(); }
  const broken = await open({ fail: ["read"] });
  try {
    assert.match(broken.all(), /Couldn’t open the notes/);
    broken.failing.clear();
    await click(named(broken.root, "Try again"));
    assert.match(broken.all(), /No descents/);
  } finally { await broken.unmount(); }
});

test("every topic the server knows has a place on the page and none is told twice", () => {
  assert.deepEqual([...ABOUT_ORDER].sort(), [...COACH_ABOUT_TOPICS].sort());
  const parts = aboutParts(dto(rich(), closed));
  assert.deepEqual(parts.kept.map(({ id }) => id), ["f2", "f1", "f5"]);
  assert.deepEqual(parts.closed, [{ topic: "allergies", state: "nothing" }, { topic: "food", state: "never" }]);
  assert.ok(!parts.untold.includes("injuries"));
});

test("the note for a doctor: ordered, dated in full, only what the person said", () => {
  const labels = doctorLabels("UTC");
  const note = doctorNote(dto(rich(), closed), { name: "Olena", today: TODAY, labels });
  assert.equal(note, `Olena, December 15, 2026

Noted from my own words in a conversation with a program; not a doctor’s conclusion.

Allergies
- Nothing of the kind

Medicines
- Ibuprofen when it swells (noted December 13, 2026, not confirmed yet)

Injuries and pain
- The right knee hurts in jumps, for years (noted November 3, 2026)

Limits
- No descents (noted December 14, 2026)

Sleep
- Asleep after midnight (noted December 1, 2026)

It has passed
- A sprained ankle (noted October 22, 2026)`);
  assert.doesNotMatch(note, /flat ground|mat|Food/, "the coach's own doing, equipment and refused topics stay out");
  assert.match(doctorNote(dto(rich(), closed), { today: TODAY, labels }), /^Notes as of December 15, 2026/);
  assert.equal(doctorNote(dto([], {}), { name: "Olena", today: TODAY, labels }), "");
});
