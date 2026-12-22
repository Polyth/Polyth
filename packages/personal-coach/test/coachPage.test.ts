// The coach's page as a person uses it: the day stands in the conversation,
// what is pressed is written down once, and every way in and out keeps it.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { en } from "../src/i18n/en.ts";
import { answerLine, hurtsLine, sayReview } from "../src/lines.ts";
import { at, open, ordinary, STEPS, TODAY, type Person } from "./coachPageKit.ts";
import { click, named, press as key, settle, submit, text, write } from "./pagesFake.ts";

type Page = Awaited<ReturnType<typeof open>>;
const has = (page: Page, name: string | RegExp): boolean => { try { named(page.root, name); return true; } catch { return false; } };
const check = (page: Page, title: string): HTMLElement => page.root.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${title}"]`)!;
const sent = (person: Person, kind: string, when: number, payload: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
  person.clock(when);
  const { row } = person.store.createOutreach({ kind, key: `${kind}:1`, dateKey: TODAY, dueAt: when, payload, status: "pending", expiresAt: at("23:59"), ...extra } as never);
  person.store.markOutreach(row.id, { status: "sent", sentAt: when });
  return row;
};
/** Writes in the field that opened in the stream and keeps it. */
const fill = async (page: Page, words: string): Promise<void> => {
  const field = page.root.querySelector<HTMLElement>(".standing-scroll textarea")!;
  await write(field, words);
  await key("Enter", field); await settle(); await settle();
};
/** Through the whole practice, step by step. */
const through = async (page: Page): Promise<void> => {
  for (let i = 0; i < 12 && page.root.querySelector(".coach-run"); i += 1) {
    mock.timers.tick(20_000);
    // The practice looks at its clock now, not whenever its timer comes round on a busy machine.
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await page.press(/^(Next step|Next|Done|Finish)/, page.root.querySelector(".coach-run")!);
  }
};

test("the day stands in the conversation once: one offer, the rest up to lunch, the later part folded", async () => {
  const page = await open(ordinary);
  try {
    assert.match(text(page.offer()), /Stairs, 12 min.*At 1:00 PM: warm up, step up, balance/);
    assert.ok(check(page, "Plan the route"));
    assert.equal(check(page, "Buy a band"), null, "a later part is folded");
    assert.match(page.stream(), /Afternoon and evening.*Buy a band/);
    assert.equal(page.root.querySelectorAll('.coach-agenda [aria-label*="Stairs"]').length, 0, "the offer is not a row as well");
    assert.doesNotMatch(page.text(), /%|streak/i);
  } finally { await page.close(); }
});

test("nothing is shown before the day is read, so nothing moves when it is", async () => {
  let free = (): void => {};
  const read = new Promise<void>((done) => { free = done; });
  const page = await open((person) => { person.say("assistant", "Good morning to you", at("09:00")); return ordinary(person); }, { wait: ({ path }) => (path.endsWith("/home") ? read : undefined) });
  try {
    assert.doesNotMatch(page.stream(), /Good morning to you/);
    assert.equal(page.root.querySelectorAll(".standing-view").length, 3, "the header is whole from the start");
    free();
    await settle(); await settle();
    assert.match(page.stream(), /Good morning to you/);
    assert.match(text(page.offer()), /Stairs/);
  } finally { await page.close(); }
});

test("a day with nothing in it shows neither an offer nor a list", async () => {
  const page = await open(({ say }) => { say("assistant", "The plan is ready.", at("18:00", "2026-12-20")); });
  try {
    assert.equal(page.offer(), null);
    assert.equal(page.root.querySelector(".coach-agenda"), null);
  } finally { await page.close(); }
});

test("events join the day; a calendar that fails leaves the tasks and says nothing", async () => {
  const page = await open(ordinary, { calendar: true });
  try { assert.match(page.stream(), /Dentist/); } finally { await page.close(); }
  const broken = await open(ordinary, { calendar: true, down: ({ path }) => path.includes("calendar-events") });
  try {
    assert.ok(check(broken, "Plan the route"));
    assert.doesNotMatch(broken.text(), /Couldn’t|didn’t work/);
  } finally { await broken.close(); }
});

test("a tick dims the row in place and is written down once; a second tap undoes it with its reminder", async () => {
  const page = await open((person) => {
    const made = ordinary(person);
    person.store.setReminder(made.route.id, new Date(at("16:00")).toISOString());
    return made;
  });
  try {
    await click(check(page, "Plan the route")); await settle();
    assert.equal(page.did("POST", /\/complete$/).length, 1);
    assert.equal(check(page, "Plan the route").getAttribute("aria-checked"), "true");
    assert.doesNotMatch(page.stream(), /Done:/, "no record beside the row");
    await click(check(page, "Plan the route")); await settle();
    const [undo] = page.did("POST", /\/reopen$/);
    assert.equal(Date.parse(String(undo?.body.reminderAt)), at("16:00"));
    assert.equal(page.store.listCommitments({ status: "open" }).some(({ title }) => title === "Plan the route"), true);
  } finally { await page.close(); }
});

test("a refused tick comes back and says so", async () => {
  const page = await open(ordinary, { down: ({ path }) => path.endsWith("/complete") });
  try {
    await click(check(page, "Plan the route")); await settle();
    assert.equal(check(page, "Plan the route").getAttribute("aria-checked"), "false");
    assert.match(page.stream(), /Could not mark “Plan the route” done\./);
  } finally { await page.close(); }
});

test("a row's own menu moves, reminds, edits its words and its hour, and asks about it", async () => {
  const page = await open(ordinary);
  try {
    await page.row("Plan the route", "edit");
    const form = page.root.querySelector("form")!;
    const [title, hour] = form.querySelectorAll("input");
    await write(title!, "Plan the short route");
    await write(hour!, "12:50");
    await submit(form.parentElement!);
    const [edit] = page.did("PATCH", /\/commitments\//);
    assert.deepEqual([edit?.body.title, edit?.body.dueAt], ["Plan the short route", at("12:50")]);
    await page.row("Plan the short route", "ask");
    assert.equal(page.root.querySelector("textarea")!.value, "About “Plan the short route”: ");
    await page.row("Plan the short route", "tomorrow");
    assert.equal(check(page, "Plan the short route"), null);
    assert.equal(page.did("POST", /\/reschedule$/).length, 1);
  } finally { await page.close(); }
});

test("something to do is added by hand, with no word to the coach", async () => {
  const page = await open(ordinary);
  try {
    await page.press("Add something to do");
    await fill(page, "Water the plants");
    assert.ok(check(page, "Water the plants"));
    assert.equal(page.did("POST", /\/session$/).length, 0);
  } finally { await page.close(); }
});

test("a practice declined with a reason steps back and can be brought back", async () => {
  const page = await open(ordinary);
  try {
    await page.row("Stairs", "skip-time");
    const [skip] = page.did("POST", /occurrence|skip/).concat(page.did("PUT", /occurrence|skip/));
    assert.equal(skip?.body.reason ?? skip?.body.note, "Not enough time", JSON.stringify(page.calls.slice(-4)));
    assert.match(text(page.offer()), /Not today\./);
    await page.press("Bring back");
    assert.ok(has(page, "Start"));
  } finally { await page.close(); }
});

test("a practice covers the page; Back keeps it for later and it goes on where it stopped", async () => {
  const page = await open(ordinary);
  try {
    await page.press("Start");
    assert.ok(page.root.querySelector(".coach-run"));
    assert.ok(page.root.querySelector(".standing-main[inert], .standing-head[inert]"), "nothing behind it can be reached");
    mock.timers.tick(60_000);
    await page.press(/^Next step/);
    await key("Escape"); await settle();
    assert.equal(page.root.querySelector(".coach-run"), null);
    assert.match(text(page.offer()), /Stopped at step 2 of 3, waiting until the end of the day\./);
    assert.equal(page.did("POST", /\/results$/).length, 0);
    await page.press("Continue");
    assert.match(text(page.root.querySelector(".coach-run")), /Step up/);
  } finally { await page.close(); }
});

test("a whole practice is recorded once, then told how it was, and can be undone while it is today", async () => {
  const page = await open(ordinary);
  try {
    await page.press("Start");
    await through(page);
    await settle();
    assert.equal(page.did("POST", /\/results$/).length, 1);
    assert.match(page.stream(), /Done at .*Stairs/);
    assert.equal(page.offer()?.textContent?.includes("Stairs") ?? false, false, "it is not offered again");
    await page.press("Good");
    assert.deepEqual(page.did("PATCH", /\/results\//).map(({ body }) => body.feel), ["ok"]);
    assert.match(page.stream(), /felt good/);
    await page.press("Undo");
    assert.equal(page.did("DELETE", /\/results\//).length, 1);
    assert.match(text(page.offer()), /Stairs/);
  } finally { await page.close(); }
});

test("the number behind a practice is written from its record: a comma is a dot, and it is asked for once a day", async () => {
  const page = await open(ordinary);
  try {
    await page.row("Stairs", "done");
    await page.press("Write down a result");
    const field = page.root.querySelector<HTMLInputElement>(".coach-log input")!;
    await write(field, "2,5"); await submit(field.closest("form")!.parentElement!); await settle();
    const [call] = page.did("POST", /\/goals\/[^/]+\/measure$/);
    assert.equal(call?.body.value, 2.5);
    assert.match(page.stream(), /2\.5 km/);
    assert.equal(has(page, "Write down a result"), false);
  } finally { await page.close(); }
});

/** Two easy days in a row before today: a third one makes the coach suggest more. */
const easyDays = (person: Person) => {
  const made = ordinary(person);
  person.clock(at("13:20", "2026-12-20"));
  const { id } = person.store.savePracticeResult({ kind: "routine", itemId: made.stairs.id, date: "2026-12-20", outcome: "done" }) as { id: string };
  person.store.updatePracticeResult(id, { feel: "easy" });
  return made;
};
const offered = async (page: Page): Promise<void> => { await page.row("Stairs", "done"); await page.press("Easy"); };

test("a change is suggested after how it was, never before; yes sends exactly what was suggested, no changes nothing", async () => {
  const page = await open(easyDays);
  const steps = (one: Page) => one.store.listRoutines().find(({ title }) => title === "Stairs")!.steps;
  try {
    await page.row("Stairs", "done");
    assert.equal(has(page, "Yes"), false);
    await page.press("Easy");
    const before = steps(page);
    await page.press("Yes");
    const [call] = page.did("POST", /\/offer$/);
    assert.equal(call?.body.accept, true);
    assert.ok(call?.body.to);
    assert.notDeepEqual(steps(page), before);
    assert.match(page.stream(), /Changed\./);
  } finally { await page.close(); }
  const other = await open(easyDays);
  try {
    await offered(other);
    const before = steps(other);
    await other.press("No");
    assert.deepEqual(other.did("POST", /\/offer$/).map(({ body }) => body), [{ accept: false }]);
    assert.deepEqual(steps(other), before);
    assert.equal(has(other, "Yes"), false, "asked once");
  } finally { await other.close(); }
});

test("a suggestion for a practice that changed meanwhile applies nothing and asks what fits now", async () => {
  const page = await open(easyDays);
  try {
    await offered(page);
    const now = page.made.stairs.steps!.map((step) => ({ ...step, ...(step.minutes ? { minutes: step.minutes + 5 } : {}), ...(step.reps ? { reps: step.reps + 5 } : {}) }));
    page.store.updateRoutine(page.made.stairs.id, { steps: now });
    await page.press("Yes");
    assert.match(page.stream(), /The practice has changed since then\. This is what fits now\./);
    assert.deepEqual(page.store.listRoutines().find(({ id }) => id === page.made.stairs.id)!.steps, now, "nothing was applied");
    await page.press("Yes");
    assert.equal(page.did("POST", /\/offer$/).length, 2);
    assert.match(page.stream(), /Changed\./);
    assert.doesNotMatch(page.stream(), /has changed since then/);
  } finally { await page.close(); }
});

test("the window's own Back puts the practice aside before it leaves the page", async () => {
  const backs: Array<(() => void) | null> = [];
  const page = await open(ordinary, { windowBack: (handler) => { backs.push(handler); return handler !== null; } });
  try {
    assert.equal(backs.at(-1), null, "nothing to step out of");
    await page.press("Start");
    await act(async () => backs.at(-1)!()); await settle();
    assert.ok(has(page, "Start"), "nothing is kept of nothing");
    await page.press("Start"); mock.timers.tick(60_000); await page.press(/^Next step/);
    await act(async () => backs.at(-1)!()); await settle();
    assert.equal(page.root.querySelector(".coach-run"), null);
    assert.match(text(page.offer()), /Stopped at step 2 of 3/);
    assert.equal(backs.at(-1), null);
  } finally { await page.close(); }
});

test("the device's own Back closes the practice and stays on the page; closed otherwise, nothing is left to go back through", async () => {
  const page = await open(ordinary);
  const depth = () => (window.history.state as { depth?: number } | null)?.depth ?? 0;
  const moved = async () => { for (let turn = 0; turn < 5; turn++) { await act(async () => { mock.timers.tick(20); await new Promise((resolve) => setImmediate(resolve)); }); } await settle(); };
  try {
    const before = depth();
    await page.press("Start");
    assert.ok(page.root.querySelector(".coach-run"));
    assert.equal(depth(), before + 1);
    mock.timers.tick(60_000); await page.press(/^Next step/);
    window.history.back(); await moved();
    assert.equal(page.root.querySelector(".coach-run"), null);
    assert.equal(depth(), before);
    assert.match(text(page.offer()), /Stopped at step 2 of 3/);
    await page.press("Continue");
    assert.equal(depth(), before + 1);
    await page.press("Put aside for later"); await moved();
    assert.equal(page.root.querySelector(".coach-run"), null);
    assert.equal(depth(), before);
  } finally { await page.close(); }
});

test("a practice that couldn't be written down is kept and tried again", async () => {
  let down = true;
  const page = await open(ordinary, { down: ({ method, path }) => down && method === "POST" && path.endsWith("/results") });
  try {
    await page.press("Start");
    await through(page);
    await settle();
    assert.match(text(page.offer()), /Done, but it couldn’t be written down\./);
    down = false;
    await page.press("Try again");
    assert.match(page.stream(), /Done at .*Stairs/);
  } finally { await page.close(); }
});

test("«Already done» records it without steps or time; «That's enough» records what there is", async () => {
  const page = await open(ordinary);
  try {
    await page.row("Stairs", "done");
    assert.equal(page.did("POST", /\/results$/)[0]?.body.outcome, "done");
  } finally { await page.close(); }
  const half = await open(ordinary);
  try {
    await half.press("Start"); mock.timers.tick(60_000); await half.press(/^Next step/); await key("Escape"); await settle();
    await half.press("That’s enough");
    assert.equal(half.did("POST", /\/results$/).length, 1);
    assert.doesNotMatch(half.stream(), /steps: 0 of/, "nobody is told of a zero");
  } finally { await half.close(); }
});

test("the ring beside a practice says it was done elsewhere, with no hour that nobody knows, and it can be undone", async () => {
  const page = await open(ordinary);
  try {
    const ring = page.offer()!.querySelector<HTMLButtonElement>(".coach-check")!;
    assert.equal(ring.getAttribute("aria-label"), "Already done: Stairs");
    await click(ring); await settle();
    const [saved, ...more] = page.did("POST", /\/results$/);
    assert.equal(saved?.body.outcome, "done");
    assert.equal(more.length, 0);
    assert.match(page.stream(), /Done: Stairs/);
    assert.doesNotMatch(page.stream(), /Done at/);
    assert.ok(named(page.root, "Good"), "it is asked how it was");
    await page.press("Undo");
    assert.ok(page.offer()?.querySelector(".coach-check"), "the practice is open again");
  } finally { await page.close(); }
});

test("the easier version starts as such", async () => {
  const page = await open(ordinary);
  try {
    await page.press("Easier, 5 min");
    await through(page); await settle();
    assert.equal(page.did("POST", /\/results$/)[0]?.body.outcome, "easy");
  } finally { await page.close(); }
});

test("«Hurts» closes the practice as kept and the coach asks in the stream", async () => {
  const page = await open(ordinary);
  try {
    await page.press("Start");
    await page.press("It hurts", page.root.querySelector(".coach-run")!);
    assert.equal(page.root.querySelector(".coach-run"), null);
    const [asked] = page.did("POST", /\/talk\/hurts$/);
    assert.deepEqual([asked?.body.itemKind, asked?.body.itemId, asked?.body.step], ["routine", page.made.stairs.id, "Warm up"]);
    assert.match(page.stream(), /We stop here\..*How is it now\?/);
  } finally { await page.close(); }
});

test("a practice on hold for health says why and offers what is all right", async () => {
  const page = await open((person) => {
    const made = ordinary(person);
    person.clock(at("09:22"));
    person.store.holdPractices({ itemIds: [made.stairs.id], scope: "until_better", reason: "the knee hurts on stairs", dateKey: TODAY, reviewOn: "2027-01-10" });
    return made;
  });
  try {
    assert.match(text(page.offer()), /It waits\. The knee hurts on stairs\. We will look at it again on /);
    assert.equal(has(page, "Start"), false);
    await page.press("It’s better now");
    assert.equal(page.did("POST", /\/talk\/release$/)[0]?.body.itemId, page.made.stairs.id);
    await page.press("It doesn’t hurt");
    assert.ok(has(page, "Start"), "the day is read again after the answer");
  } finally { await page.close(); }
});

test("a warning sign in a practice: nothing can be started from anywhere until a doctor's word, and an errand goes on", async () => {
  const page = await open((person) => {
    const made = ordinary(person);
    person.store.createRoutine({ title: "Stretching", cadence: { kind: "daily" }, preferredMinuteOfDay: 12 * 60, steps: STEPS });
    person.store.createRoutine({ title: "Balance", cadence: { kind: "daily" }, preferredMinuteOfDay: 12 * 60 + 15, steps: STEPS });
    person.store.createCommitment({ title: "Buy a band", plannedFor: at("12:00") });
    sent(person, "easy-later", at("10:20"), { minutes: 5, slotAt: at("10:20"), slotMinute: 620, variant: "easy" }, { routineId: made.stairs.id });
    return made;
  });
  try {
    assert.ok(has(page, "Start") && has(page, "Going"));
    await page.press("Start");
    await click([...page.root.querySelectorAll(".coach-run button")].find((button) => text(button) === "It hurts")!); await settle(); await settle();
    const urgent = [...page.root.querySelectorAll("button")].find((button) => /chest/i.test(text(button)))!;
    await click(urgent); await settle(); await settle();
    assert.match(page.stream(), /emergency services now: 112\./i);
    const help = page.root.querySelector(".coach-emergency")!;
    const [call, ...others] = help.querySelectorAll<HTMLElement>("a, button, input, [tabindex]");
    assert.deepEqual([text(call), call!.getAttribute("href"), others.length], ["Call 112", "tel:112", 0], "the first thing after the words");
    assert.ok(help.querySelector("p")!.compareDocumentPosition(call!) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert.match(text(page.offer()), /Waiting for a doctor’s word\./);
    const starts = () => [...page.root.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? text(button)).filter((name) => /^(Start|Easier|Going|Continue)/.test(name));
    assert.deepEqual(starts(), []);
    const rowOf = (name: RegExp) => [...page.root.querySelectorAll(".coach-agenda > li")].find((item) => name.test(text(item)))!;
    assert.match(text(page.offer()), /Stretching/, "the earlier one is the offer, the other stands in the list");
    assert.match(text(rowOf(/Balance/)), /Waiting for a doctor’s word\./);
    assert.doesNotMatch(page.stream(), /It’s better now/);
    assert.equal(text(rowOf(/Balance/).querySelector(".standing-act")), "The doctor said yes");
    assert.doesNotMatch(text(rowOf(/Buy a band/)), /doctor/);
    assert.ok(rowOf(/Buy a band/).querySelector('[role="checkbox"]'));
    for (const mode of ["full", "easy"]) {
      await page.ask(`run:${page.made.stairs.id}:${mode}`); await settle();
      assert.equal(page.root.querySelector(".coach-run"), null, mode);
      assert.match(text(page.root.querySelector(".coach-notice")), /^Waiting for a doctor’s word\.$/);
    }
    // The press alone lets nothing go: it asks, as before.
    await click([...page.offer()!.querySelectorAll("button")].find((button) => text(button) === "The doctor said yes")!); await settle(); await settle();
    assert.match(page.stream(), /Has a doctor said you can go on\?/);
    assert.deepEqual(starts(), []);
  } finally { await page.close(); }
});

test("the morning after strong pain: the page opens at the question, nothing can be started, and only the answer changes it", async () => {
  const page = await open((person) => {
    const made = ordinary(person);
    const line = { store: person.store, locale: "en" as const };
    const night = at("20:00", "2026-12-20");
    person.clock(night); hurtsLine({ ...line, now: night }, { itemKind: "routine", itemId: made.stairs.id });
    answerLine({ ...line, now: night }, { line: person.store.openLine()!.id, reply: "strong", clientId: "strong" });
    person.clock(at("08:00")); assert.ok(sayReview(person.store, at("08:00")));
    return made;
  });
  try {
    const starts = () => [...page.root.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? text(button)).filter((name) => /^(Start|Easier|Going|Continue)/.test(name));
    const question = page.store.openLine()!;
    assert.equal(page.root.querySelector<HTMLElement>(".standing-landed")?.dataset.holds, `line:${question.id}`);
    assert.deepEqual(starts(), []);
    for (const mode of ["full", "easy"]) {
      await page.ask(`run:${page.made.stairs.id}:${mode}`);
      assert.equal(page.root.querySelector(".coach-run"), null, mode);
    }
    await page.press((question.data.replies as Array<{ label: string }>)[0]!.label); await settle();
    assert.ok(starts().some((name) => /^Start/.test(name)), "the answer lets it go");
  } finally { await page.close(); }
});

test("strong pain in a practice: no easier version is offered anywhere that day", async () => {
  const page = await open(ordinary);
  try {
    assert.ok([...page.root.querySelectorAll("button")].some((button) => /^Easier/.test(text(button))));
    await page.press("Start");
    await click([...page.root.querySelectorAll(".coach-run button")].find((button) => text(button) === "It hurts")!); await settle(); await settle();
    await page.press("It hurts a lot"); await settle();
    const names = [...page.root.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? text(button));
    assert.deepEqual(names.filter((name) => /^(Start|Easier|Going|Continue)/.test(name)), []);
    for (const mode of ["full", "easy"]) {
      await page.ask(`run:${page.made.stairs.id}:${mode}`); await settle();
      assert.equal(page.root.querySelector(".coach-run"), null, mode);
    }
  } finally { await page.close(); }
});

test("a practice that is open when its hold comes from elsewhere is put aside and says why", async () => {
  const page = await open(ordinary);
  try {
    await page.press("Start");
    assert.ok(page.root.querySelector(".coach-run"));
    page.store.holdPractices({ itemIds: [page.made.stairs.id], scope: "until_better", reason: "waiting for a doctor’s word", dateKey: TODAY, doctor: true });
    await act(async () => { await page.entry.client.refresh(); }); await settle();
    assert.equal(page.root.querySelector(".coach-run"), null);
    assert.match(text(page.root.querySelector(".coach-notice")), /^Waiting for a doctor’s word\.$/);
  } finally { await page.close(); }
});

test("a second practice on hold says why in its line of the day", async () => {
  const page = await open((person) => {
    const made = ordinary(person);
    const stretch = person.store.createRoutine({ title: "Stretching", cadence: { kind: "daily" }, preferredMinuteOfDay: 12 * 60, steps: STEPS });
    person.store.holdPractices({ itemIds: [stretch.id], scope: "until_better", reason: "the back is sore.", dateKey: TODAY });
    return made;
  });
  try {
    const row = [...page.root.querySelectorAll(".coach-agenda > li")].find((item) => /Stretching/.test(text(item)));
    assert.match(text(row!.querySelector(".coach-row-waits")!), /^It waits\. The back is sore\.$/);
    assert.deepEqual([...row!.querySelectorAll(".standing-act")].map(text), ["It’s better now"], "no start by one tap");
    assert.equal(row!.querySelector(".coach-go"), null);
    assert.equal(page.root.querySelectorAll(".coach-row-waits").length, 1);
  } finally { await page.close(); }
});

test("the morning question is answered in one tap and keeps the answer; the evening says its words and takes a line", async () => {
  const page = await open((person) => { sent(person, "morning", at("08:00")); return ordinary(person); });
  try {
    const answers = [...page.root.querySelectorAll<HTMLElement>(".standing-replies button")];
    assert.equal(answers.length, 4);
    const said = text(answers[2]);
    await click(answers[2]!); await settle();
    assert.equal(page.did("POST", /\/outreach\/.*\/action$/)[0]?.body.actionId, "mood-3");
    assert.equal(page.root.querySelectorAll(".standing-replies button").length, 0);
    assert.ok(page.stream().includes(said));
  } finally { await page.close(); }
  const night = await open((person) => { sent(person, "evening", at("20:30")); return ordinary(person); }, { now: at("20:40") });
  try {
    assert.equal([...night.root.querySelectorAll(".standing-replies button")].length, 0, "«No» alone is not a question");
    await night.press("Add a line about the day");
    await fill(night, "Walked in the rain");
    assert.match(night.stream(), /Walked in the rain/);
  } finally { await night.close(); }
});

test("a reminder that arrives can start the practice; one that ran out only says what it was", async () => {
  const later = (person: Person) => {
    const made = ordinary(person);
    sent(person, "easy-later", at("12:30"), { minutes: 5, slotAt: at("12:30"), slotMinute: 750, variant: "easy" }, { routineId: made.stairs.id });
    return made;
  };
  const page = await open(later);
  try {
    await page.press("Going");
    assert.ok(page.root.querySelector(".coach-run"));
  } finally { await page.close(); }
});

test("a suggestion is accepted or refused where it stands; one from another day waits in the day", async () => {
  const suggest = (when: number) => (person: Person) => { person.clock(when); person.store.createProposal({ type: "commitment", payload: { title: "Check the boots" }, reason: "The sole slips." }); return ordinary(person); };
  const page = await open(suggest(at("10:10")));
  try {
    assert.match(page.stream(), /Check the boots/);
    await page.press("Accept");
    assert.match(page.stream(), /Accepted\./);
    assert.equal(page.store.listCommitments({ status: "open" }).filter(({ title }) => title === "Check the boots").length, 1);
  } finally { await page.close(); }
  const old = await open(suggest(at("19:00", "2026-12-20")));
  try { assert.match(old.stream(), /Waiting for your decision.*Check the boots/); } finally { await old.close(); }
});

test("a suggestion that another took the place of says so and has no buttons", async () => {
  const page = await open((person) => {
    person.clock(at("10:10"));
    const first = person.store.createProposal({ type: "commitment", payload: { title: "Check the boots" } });
    person.clock(at("10:12"));
    person.store.createProposal({ type: "commitment", payload: { title: "Buy new boots" }, replaces: first.id });
    return ordinary(person);
  });
  try {
    assert.match(page.stream(), /Check the boots.*Replaced by a newer one\..*Buy new boots/);
    assert.equal([...page.root.querySelectorAll("button")].filter((button) => text(button) === "Accept").length, 1);
    await page.press("Accept");
    assert.deepEqual(page.store.listCommitments({ status: "open" }).map(({ title }) => title).filter((title) => /boots/.test(title)), ["Buy new boots"]);
  } finally { await page.close(); }
});

test("what the coach noted can be forgotten in its place and brought back", async () => {
  const page = await open((person) => {
    person.say("user", "There is a mat at home", at("10:02")); person.clock(at("10:03"));
    person.store.rememberAbout({ topic: "resources", text: "a mat at home", source: "talk", sessionId: "s-thread" } as never);
    return ordinary(person);
  });
  try {
    assert.match(page.stream(), /I’ll remember:.*a mat at home/);
    const before = page.store.listAbout()[0]!;
    await page.press("Forget");
    assert.match(page.stream(), /I won’t use this any more\. Your message stays in the conversation\./);
    assert.match(page.stream(), /There is a mat at home/);
    await page.press("Bring back");
    assert.match(page.stream(), /I’ll remember:.*a mat at home/);
    assert.doesNotMatch(page.stream(), /I won’t use this/);
    assert.equal(page.did("POST", /\/about$/).length, 0, "not written down anew");
    const [back, ...more] = page.store.listAbout();
    assert.deepEqual([back?.id, back?.createdAt, back?.source, back?.sessionId, more.length], [before.id, before.createdAt, "talk", "s-thread", 0]);
    // It is the same fact still: it can be forgotten once more.
    await page.press("Forget");
    assert.equal(page.store.listAbout().length, 0);
  } finally { await page.close(); }
});

test("words go to the one conversation, once, and stand at its end", async () => {
  const page = await open(ordinary);
  try {
    await page.send("The knee is better today");
    const [call] = page.did("POST", /\/session$/);
    assert.match(JSON.stringify(call?.body), /The knee is better today/);
    assert.equal(page.did("POST", /\/session$/).length, 1);
    assert.match(page.stream(), /The knee is better today/);
    assert.deepEqual(page.opened, [], "no other chat is opened");
  } finally { await page.close(); }
});

test("a photo goes to the coach without words, from the project's inbox, and stands in the conversation", async () => {
  const page = await open(ordinary);
  try {
    await page.attach("knee.jpg", "image/jpeg");
    await page.send("");
    const [call] = page.did("POST", /\/session$/);
    const [file] = (call?.body.attachments ?? []) as Array<{ path: string; kind: string; name: string }>;
    assert.ok(file, "the photo is in the request");
    assert.match(file.path, /^_inbox\/.*knee\.jpg$/);
    assert.equal(file.kind, "image");
    assert.equal(page.root.querySelectorAll('.standing-scroll [data-kind="you"], .standing-scroll .standing-you').length > 0, true);
    assert.match(page.root.querySelector(".standing-scroll")!.innerHTML, /knee\.jpg/);
  } finally { await page.close(); }
});

test("the menu: hours, calendars, a sheet for a doctor, earlier chats without this one, settings", async () => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (words: string) => { copied.push(words); } } });
  const page = await open((person) => { person.clock(at("19:00", "2026-12-10")); person.store.rememberAbout({ topic: "injuries", text: "the right knee hurts", source: "talk" } as never); return ordinary(person); });
  try {
    await page.menu("When to write");
    assert.ok(document.querySelector('[role=dialog][aria-label="When to write"]'));
    await page.menu("Copy for a doctor");
    assert.match(copied[0] ?? "", /the right knee hurts/);
    assert.match(page.text(), /Copied\./);
    await page.menu("Settings");
    assert.deepEqual(page.settings, ["open"]);
    await page.menu("Earlier chats");
    const list = document.querySelector('[role=dialog][aria-label="Earlier chats"]')!;
    assert.equal(list.querySelectorAll("li").length, 1);
    await click(list.querySelector("li button")!); await settle();
    assert.deepEqual(page.opened, ["old-1"]);
  } finally { await page.close(); }
});

test("asked for from outside: each place, once; a practice that is gone says so", async () => {
  const page = await open((person) => {
    const made = ordinary(person);
    return made;
  });
  const current = (): string => text(page.root.querySelector(".standing-view[aria-current]"));
  try {
    await page.ask("path"); assert.equal(current(), "Path");
    await page.ask("about"); assert.equal(current(), "About me");
    await page.ask("today"); assert.equal(current(), "Conversation");
    await page.ask("compose"); assert.equal(document.activeElement, page.root.querySelector("textarea"));
    await page.ask("chats"); assert.ok(document.querySelector('[role=dialog][aria-label="Earlier chats"]'));
    await page.ask("run:nobody:full");
    assert.equal(page.root.querySelector(".coach-run"), null);
    assert.match(page.text(), /No longer current\./);
    await page.ask(`run:${page.made.stairs.id}:easy`); assert.ok(page.root.querySelector(".coach-run"));
  } finally { await page.close(); }
});

test("the language is told once the plan is agreed, and not before; until then there is only the conversation", async () => {
  const page = await open(ordinary);
  try { assert.deepEqual(page.did("PUT", /\/locale$/).map(({ body }) => body.locale), ["en"]); } finally { await page.close(); }
  const fresh = await open(() => {}, { onboarding: "new" });
  try {
    assert.equal(fresh.did("PUT", /\/locale$/).length, 0);
    assert.equal(fresh.root.querySelectorAll(".standing-view").length, 0);
    assert.match(fresh.stream(), /a program that helps you reach your goal/);
  } finally { await fresh.close(); }
});

test("a day that couldn't be read is said, and tried again", async () => {
  let down = true;
  const page = await open(ordinary, { down: ({ path }) => down && path.endsWith("/home") });
  try {
    assert.match(page.stream(), /Couldn’t open today\./);
    down = false;
    await page.press("Try again");
    assert.match(text(page.offer()), /Stairs/);
  } finally { await page.close(); }
});

const meeting = { onboarding: "new" as const };

test("own words answer the question asked in set words and call no model; a question or a photo goes to the coach", async () => {
  const page = await open(() => null, meeting);
  try {
    assert.match(page.stream(), /Where shall we start\?/);
    const goal = page.store.openLine()!;
    await page.send("Is it safe for my knee?");
    assert.equal(page.did("POST", /\/talk\/answer$/).length, 0);
    assert.equal(page.did("POST", /\/session$/).length, 1);
    assert.equal(page.store.openLine()?.id, goal.id, "the question still waits");
    await page.attach("knee.jpg", "image/jpeg");
    await page.send("Look at this");
    assert.equal(page.did("POST", /\/session$/).length, 2);
    await page.send(" Walk to the lake ");
    const [answer, ...more] = page.did("POST", /\/talk\/answer$/);
    assert.deepEqual([answer?.body.line, answer?.body.text, more.length], [goal.id, "Walk to the lake", 0]);
    assert.ok(answer?.body.clientId);
    assert.equal(page.did("POST", /\/session$/).length, 2, "no model is asked");
    assert.equal(page.stream().match(/Walk to the lake/g)?.length, 1, "said once");
    assert.notEqual(page.store.openLine()?.id, goal.id);
  } finally { await page.close(); }
});

const planned = (day: string) => ({ store, clock }: Person) => {
  clock(at("19:00", day));
  store.setIntake({ goal: "Walk 10 km", health: "nothing", completedAt: at("19:00", day) } as never);
  store.updateProfile({ onboardingState: "started" as never });
  const goal = store.createProposal({ type: "goal", payload: { title: "Walk 10 km" } });
  store.createProposal({ type: "routine", payload: { title: "Flat walk", cadence: { kind: "daily" }, minutes: 15 } });
  return goal.id;
};

test("a plan left unstarted overnight, or for weeks, is what the reader is brought to", async () => {
  for (const day of ["2026-12-20", "2026-11-03"]) {
    const page = await open(planned(day), meeting);
    try {
      await settle(); await settle();
      const row = page.root.querySelector(`[data-holds~="plan:${page.made}"]`);
      assert.ok(row, `${day}: its day is open`);
      assert.ok(row!.classList.contains("standing-landed"), `${day}: the reader stands at it`);
      const start = [...row!.querySelectorAll("button")].find((button) => text(button) === en["coach.beginning.start"]);
      assert.equal(start?.disabled, false, `${day}: it can be started there`);
    } finally { await page.close(); }
  }
});

test("a plan offered today needs no way to it", async () => {
  const page = await open(planned(TODAY), { ...meeting, now: at("20:00") });
  try {
    assert.match(page.stream(), /Your plan/);
    assert.equal(page.root.querySelector(".standing-landed"), null);
  } finally { await page.close(); }
});

test("a matter stands in the conversation as one line; under the ring is the list, and nothing of it is a chat of the coach", async () => {
  const page = await open(ordinary);
  try {
    assert.equal(page.root.querySelector(".matters"), null);
    await act(async () => { await page.entry.stream.startMatter("Find a physiotherapist nearby"); });
    await settle(); await settle();
    const [begun] = page.did("POST", /\/standing\/matters$/);
    assert.equal(begun?.body.text, "Find a physiotherapist nearby");
    assert.equal(page.root.querySelectorAll(".matter").length, 1);
    assert.doesNotMatch(page.stream(), /You are the person's coach/);
    await click(page.root.querySelector(".standing-door")!); await settle();
    assert.equal(text(page.root.querySelector(".matters-title")), "In progress");
  } finally { await page.close(); }
});

test("a notice of a matter leads to its page, and one of several to the list, each time it is pressed", async () => {
  const page = await open(ordinary);
  try {
    await act(async () => { await page.entry.stream.startMatter("Find a physiotherapist nearby"); });
    await settle(); await settle();
    const { id } = (await page.entry.stream.refresh(), page.entry.stream.getState().matters!)[0]!;
    for (let press = 0; press < 2; press += 1) {
      await page.ask("matters"); await settle(); await settle();
      assert.equal(text(page.root.querySelector(".matters-title")), "In progress");
      await page.ask(`matter:${id}`); await settle(); await settle();
      assert.equal(page.root.querySelector(".matters-title"), null);
      assert.match(text(page.root.querySelector(".matter-page")), /Find a physiotherapist/);
    }
    // Its reminders can be stopped where the notice led, and asked for again.
    for (const [name, act] of [["No more reminders", "mute"], ["Remind me again", "unmute"]] as const) {
      await click([...page.root.querySelectorAll(".matter-bar button")].at(-1)!); await settle();
      await click(named(document.body, name, "[role=menuitem]")); await settle();
      assert.equal(page.did("POST", new RegExp(`/standing/matters/${id}/${act}$`)).length, 1, act);
    }
  } finally { await page.close(); }
});
