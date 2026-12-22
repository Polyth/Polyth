// «Відкрити» on a notice of the coach's: from the button's answer on the server,
// through the package's own entry, to what then stands open on the page.
import test from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import type { PageDefinition } from "@polyth/web-sdk";
import { en } from "../src/i18n/en.ts";
import { answerLine, hurtsLine, sayReview } from "../src/lines.ts";
import { createCoachActionHandler } from "../src/outreachActions.ts";
import { COACH_HOME_PAGE_ID } from "../src/template.ts";
import { at, open, ordinary, TODAY, type Person } from "./coachPageKit.ts";
import { settle, text } from "./pagesFake.ts";
import { COACH_PROJECT } from "./projectHarness.ts";

const { deliverPackageIntent } = await import("@polyth/web-sdk/package-intents");
const { default: coach } = await import("../widgets/main.tsx");

type Page = Awaited<ReturnType<typeof open>>;
type Opened = { pageId: string; resource: string | null; projectId?: string };

const words = (key: string, values: Record<string, unknown> = {}): string =>
  ((en as Record<string, string>)[key] ?? key).replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));

/** The package as the shell starts it: only what it says to the navigation is kept. */
function start() {
  const opened: Opened[] = [];
  const pages: PageDefinition[] = [];
  const state = { activeProjectId: null, activeSessionId: null, activeView: "session", overlay: null, railPlugin: null };
  const known: Record<string, unknown> = {
    store: { getSnapshot: () => state, subscribe: () => () => {} },
    navigation: { openPage: (pageId: string, resource: string | null, options: { projectId?: string }) => {
      // As the shell does: a page nobody has registered yet does not open.
      if (!pages.some(({ id }) => id === pageId)) return false;
      opened.push({ pageId, resource, ...options });
      return true;
    } },
    pages: { register: (page: PageDefinition) => { pages.push(page); return () => {}; } },
    ui: { components: {}, locale: { translate: words, get: () => "en" } },
  };
  /** Any other seam takes what it is given and hands back its undo. */
  const seam = (): unknown => new Proxy(() => () => {}, { get: () => seam() });
  const host = new Proxy(known, { get: (own, name) => own[name as string] ?? seam() });
  const stop = (coach as unknown as (host: unknown) => () => () => void)(host)();
  return { opened, pages, stop };
}

/** Sent as the scheduler sends it. */
const sent = (person: Person, kind: string, when: number, payload: Record<string, unknown> = {}, routineId?: string) => {
  const { row } = person.store.createOutreach({ kind, key: `${kind}:1`, dateKey: TODAY, dueAt: when, payload, ...(routineId ? { routineId } : {}) } as never);
  person.store.markOutreach(row.id, { status: "sent", sentAt: when });
  return row;
};
/** What the server answers to a press. */
async function pressed(page: Page, target: { type: "outreach"; outreachId: string } | { type: "practice"; routineId: string; dateKey: string } | { type: "task"; commitmentId: string; at: string }, actionId: string): Promise<string> {
  const handler = createCoachActionHandler({ storeFor: async () => page.store, now: () => Date.now() });
  const outcome = await handler.handle({ account: { userId: "user", spaceId: "space-a" }, projectId: COACH_PROJECT, target, actionId });
  assert.equal(outcome.open?.projectId, COACH_PROJECT);
  return outcome.open!.intent!;
}
/** Through the package, with Polyth closed when it is pressed or already open; then the page it asked for. */
async function lead(page: Page, intent: string, closed: boolean): Promise<void> {
  let app = closed ? undefined : start();
  deliverPackageIntent("personal-coach", { projectId: COACH_PROJECT, intent });
  app ??= start();
  try {
    assert.deepEqual(app.opened, [{ pageId: COACH_HOME_PAGE_ID, resource: intent, projectId: COACH_PROJECT }]);
    await (closed ? page.ask : page.hear)(app.opened[0]!.resource!); await settle(); await settle();
  } finally { app.stop(); }
}

/** The entry the reader was brought to. */
const found = (page: Page): string | undefined => page.root.querySelector<HTMLElement>(".standing-landed")?.dataset.holds;

for (const closed of [false, true]) {
  const when = closed ? "with Polyth closed" : "with Polyth open";

  test(`a practice's notice begins it, whole or easier, ${when}`, async () => {
    for (const [actionId, step] of [["start", /Warm up/], ["easy", /Only balance/]] as const) {
      const page = await open(ordinary);
      try {
        await lead(page, await pressed(page, { type: "practice", routineId: page.made.stairs.id, dateKey: TODAY }, actionId), closed);
        assert.match(text(page.root.querySelector(".coach-run")), step);
      } finally { await page.close(); }
    }
  });

  test(`the evening's notice leads to that evening, not to what was said last, ${when}`, async () => {
    const page = await open((person) => {
      const row = sent(person, "evening", at("20:30"));
      person.say("user", "One more thing", at("20:35"));
      return { ...ordinary(person), row };
    }, { now: at("20:40") });
    try {
      await lead(page, await pressed(page, { type: "outreach", outreachId: page.made.row.id }, "open"), closed);
      assert.equal(found(page), `moment:${page.made.row.id}`);
    } finally { await page.close(); }
  });

  test(`the week's notice leads to that week's story, ${when}`, async () => {
    const page = await open((person) => {
      person.clock(at("18:00"));
      const { week } = person.store.createWeek({ weekKey: "2026-W51", payload: { from: "2026-12-14", to: "2026-12-20", cards: [] } });
      const row = sent(person, "weekly", at("18:00"), { weekId: week.id, weekKey: "2026-W51" });
      person.say("user", "One more thing", at("18:05"));
      return { ...ordinary(person), row, week };
    }, { now: at("18:10") });
    try {
      await lead(page, await pressed(page, { type: "outreach", outreachId: page.made.row.id }, "open"), closed);
      assert.equal(found(page), `week:${page.made.week.id}`);
    } finally { await page.close(); }
  });

  // `matter:<id>` and `matters` are what the server answers: matterReminders.test.ts.
  test(`a matter's notice leads to its page, and one of several to their list, ${when}`, async () => {
    const page = await open(ordinary);
    try {
      await act(async () => { await page.entry.stream.startMatter("Find a physiotherapist nearby"); });
      await settle(); await page.entry.stream.refresh();
      await lead(page, `matter:${page.entry.stream.getState().matters![0]!.id}`, closed);
      assert.match(text(page.root.querySelector(".matter-page")), /Find a physiotherapist/);
      await lead(page, "matters", closed);
      assert.equal(text(page.root.querySelector(".matters-title")), "In progress");
    } finally { await page.close(); }
  });
}

/** What the page may not do on a tap: begin a practice, or take it for an answer. */
const quiet = (page: Page): void => {
  assert.equal(page.root.querySelector(".coach-run") === null, true, "nothing is begun");
  assert.equal(page.calls.filter(({ method, path }) => method !== "GET" && /outreach|run|done|complete/.test(path)).length, 0);
};

for (const closed of [false, true]) {
  const when = closed ? "with Polyth closed" : "with Polyth open";

  test(`a tap on a practice's notice shows it and begins nothing, ${when}`, async () => {
    const page = await open(ordinary);
    try {
      const target = { type: "practice", routineId: page.made.stairs.id, dateKey: TODAY } as const;
      const intent = await pressed(page, target, "show");
      assert.equal(intent, `item:${page.made.stairs.id}`);
      await lead(page, intent, closed);
      assert.match(text(page.root.querySelector(".standing-landed")), /Stairs/);
      quiet(page);
      await lead(page, await pressed(page, target, "start"), closed);
      assert.match(text(page.root.querySelector(".coach-run")), /Warm up/, "its buttons still work");
    } finally { await page.close(); }
  });

  test(`a tap on a task's notice opens its part of the day at its row, ${when}`, async () => {
    const page = await open((person) => { person.say("user", "Good morning", at("08:05")); return ordinary(person); });
    try {
      const row = () => page.root.querySelector<HTMLElement>(`[data-holds="row:${page.made.band.id}"]`);
      assert.equal(row() === null, true, "folded until then");
      await lead(page, await pressed(page, { type: "task", commitmentId: page.made.band.id, at: "" }, "show"), closed);
      assert.equal(found(page), `row:${page.made.band.id}`);
      assert.match(text(row()), /Buy a band/);
      assert.equal(document.activeElement === row(), true, "reading goes on from it");
      assert.notEqual(page.store.getCommitment(page.made.band.id)!.status, "completed");
      quiet(page);
    } finally { await page.close(); }
  });

  test(`a tap on the morning's, the evening's or the week's notice leads to that message, also once it is answered, ${when}`, async () => {
    for (const kind of ["morning", "evening", "weekly"]) for (const answered of [false, true]) {
      const page = await open((person) => {
        person.clock(at("08:00"));
        const { week } = person.store.createWeek({ weekKey: "2026-W51", payload: { from: "2026-12-14", to: "2026-12-20", cards: [] } });
        const row = sent(person, kind, at("08:00"), kind === "weekly" ? { weekId: week.id, weekKey: "2026-W51" } : {});
        if (answered) person.store.answerOutreach(row.id, { action: "mood-3", message: "Noted" });
        person.say("user", "One more thing", at("08:05"));
        return { ...ordinary(person), row, week };
      });
      try {
        const before = page.store.getOutreach(page.made.row.id);
        await lead(page, await pressed(page, { type: "outreach", outreachId: page.made.row.id }, "show"), closed);
        assert.equal(found(page), kind === "weekly" ? `week:${page.made.week.id}` : `moment:${page.made.row.id}`, `${kind}, ${answered}`);
        assert.deepEqual(page.store.getOutreach(page.made.row.id), before);
        quiet(page);
      } finally { await page.close(); }
    }
  });

  test(`a tap on the notice of what is gone opens the conversation, ${when}`, async () => {
    const page = await open((person) => {
      const made = ordinary(person);
      person.say("user", "The last words", at("12:30"));
      person.store.updateRoutine(made.stairs.id, { status: "archived" });
      person.store.cancelCommitment(made.band.id);
      return made;
    });
    try {
      for (const target of [
        { type: "practice", routineId: page.made.stairs.id, dateKey: TODAY }, { type: "practice", routineId: "none", dateKey: TODAY },
        { type: "task", commitmentId: page.made.band.id, at: "" }, { type: "task", commitmentId: "none", at: "" }, { type: "outreach", outreachId: "none" },
      ] as const) assert.equal(await pressed(page, target, "show"), "today");
      // Gone between the server's answer and the page.
      await lead(page, `item:${page.made.band.id}`, closed);
      assert.match(text(page.root.querySelector(".standing-landed")), /The last words/);
      quiet(page);
    } finally { await page.close(); }
  });
}

test("a task made while the page stood open: its notice brings it", async () => {
  const page = await open(ordinary);
  try {
    const task = page.store.createCommitment({ title: "Call the shop", dueAt: at("18:00") });
    await lead(page, await pressed(page, { type: "task", commitmentId: task.id, at: "" }, "show"), false);
    assert.equal(found(page), `row:${task.id}`);
  } finally { await page.close(); }
});

test("the evening came while the page stood open: its notice brings it, though the page has not read it yet", async () => {
  const page = await open(ordinary, { now: at("20:40") });
  try {
    const row = sent({ store: page.store } as Person, "evening", at("20:30"));
    await lead(page, await pressed(page, { type: "outreach", outreachId: row.id }, "open"), false);
    assert.equal(found(page), `moment:${row.id}`);
  } finally { await page.close(); }
});

test("what the page does not know opens nothing, and a stopped package hears nothing", () => {
  const app = start();
  for (const intent of ["", "toString", "matter:", "run:x", "moment:x"]) deliverPackageIntent("personal-coach", { projectId: COACH_PROJECT, intent });
  deliverPackageIntent("agents", { projectId: COACH_PROJECT, intent: "today" });
  assert.deepEqual(app.opened, []);
  app.stop();
  deliverPackageIntent("personal-coach", { projectId: COACH_PROJECT, intent: "today" });
  assert.deepEqual(app.opened, []);
  start().stop();
});

/** Strong pain said on the 20th and asked about on the morning of the 21st, without an answer. */
const strongPain = (person: Person) => {
  const made = ordinary(person);
  const night = at("20:00", "2026-12-20");
  const line = { store: person.store, locale: "en" as const, now: night };
  person.clock(night); hurtsLine(line, { itemKind: "routine", itemId: made.stairs.id });
  answerLine(line, { line: person.store.openLine()!.id, reply: "strong", clientId: "strong" });
  person.clock(at("08:00")); sayReview(person.store, at("08:00"));
  return { ...made, row: sent(person, "morning", at("08:00"), { line: person.store.openLine()!.id }), line: person.store.openLine()! };
};

for (const closed of [false, true]) test(`the morning after strong pain: its notice leads to "How is it now?", the only question of that morning, with Polyth ${closed ? "closed" : "open"}`, async () => {
  const page = await open(strongPain);
  try {
    for (const actionId of ["show", "open"]) {
      await lead(page, await pressed(page, { type: "outreach", outreachId: page.made.row.id }, actionId), closed);
      assert.equal(found(page), `line:${page.made.line.id}`);
    }
    const told = text(page.root.querySelector("[data-today]"));
    assert.equal(told.split("How is it now?").length, 2);
    assert.ok(!told.includes("How are you today?"));
    assert.equal(page.root.querySelector<HTMLElement>("[data-today] [data-holds]")?.dataset.holds, `line:${page.made.line.id}`, "it stands first");
  } finally { await page.close(); }
});

test("asked again on the next morning while the page stood open: yesterday's copy goes", async () => {
  const page = await open(strongPain);
  try {
    const copies = () => [...page.root.querySelectorAll<HTMLElement>("[data-holds^='line:']")].filter((row) => text(row).includes("How is it now?")).map((row) => row.dataset.holds);
    assert.deepEqual(copies(), [`line:${page.made.line.id}`]);
    const next = at("08:00", "2026-12-22");
    page.at(next);
    assert.equal(sayReview(page.store, next), true);
    await act(async () => { await page.entry.stream.refresh(); }); await settle(); await settle();
    assert.equal(page.entry.stream.getState().today, "2026-12-22");
    assert.deepEqual(copies(), [`line:${page.store.openLine()!.id}`]);
  } finally { await page.close(); }
});
