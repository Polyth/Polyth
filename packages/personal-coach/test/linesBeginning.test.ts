// Getting to know one another: every step, every way past it, and what is and is not decided by it.
import test from "node:test";
import assert from "node:assert/strict";
import { resetCoachData } from "../src/maintenance.ts";
import { nextOutreach } from "../src/outreach.ts";
import { nextPracticeNotice } from "../src/practiceNotices.ts";
import { clockIn, minutesIn, saysNothing } from "../src/lines/understand.ts";
import { buildCoachContext } from "../src/context.ts";
import { DAY, linesKit, NOW } from "./linesKit.ts";

test("the whole way: seven questions, the plan asked for out of sight, the hours last", async () => {
  const kit = linesKit();
  await kit.toPlan();
  assert.deepEqual(kit.said(), [
    "them: Привіт, я коуч: програма, що допомагає дійти до твоєї цілі.\n\nЩодня пропонуватиму одну невелику справу й пам’ятатиму важливе про тебе. Це завжди можна змінити.",
    "them: З чого почнемо?", "you: Більше рухатися",
    "them: Як зрозуміємо, що вийшло?", "you: Пройду 10 км",
    "them: Я не лікар, тому запитаю спочатку: чи є щось, що варто берегти? Біль, хвороба, обмеження.", "you: Нічого особливого",
    "them: Добре. Якщо щось з’явиться, просто напиши.",
    "them: Скільки часу на день у тебе справді є?", "you: 15 хв",
    "them: Коли зручніше?", "you: Уранці",
    "them: Складаю план, це до трьох хвилин. Сторінку можна закрити: він чекатиме тут.",
  ]);
  const intake = kit.store.getIntake()!;
  assert.deepEqual([intake.goal, intake.measure, intake.health, intake.minutesPerDay, intake.preferredTimes, intake.area], ["Більше рухатися", "Пройду 10 км", "nothing", 15, ["morning"], "fitness"]);
  assert.equal(typeof intake.completedAt, "number");
  assert.equal(kit.sent.length, 1);
  assert.equal(kit.sent[0]!.displayText, "", "the request is not shown");
  assert.match(kit.sent[0]!.text, /Build my starting plan/);
  assert.doesNotMatch(kit.sent[0]!.text, /gentler plan/);
  assert.equal(kit.store.openLine(), undefined);
  assert.deepEqual(kit.store.aboutTopics().filter(({ state }) => state === "nothing").map(({ topic }) => topic), ["injuries", "limits"]);
  kit.close();
});

test("lines stand one after another also within one millisecond, with the fact between answer and reply", async () => {
  const kit = linesKit();
  await kit.begin(); await kit.pick("move"); await kit.pick("choose");
  await kit.write("Болить спина після дня за столом");
  const order = kit.book().map(({ id, kind, text }) => (kind === "fact" ? `fact ${text}` : `${id.split(":")[0]} ${kind}`)).slice(-5);
  assert.deepEqual(order, ["line them", "line you", "fact Болить спина після дня за столом", "line them", "line them"]);
  assert.equal(new Set(kit.lines().map(({ createdAt }) => createdAt)).size, kit.lines().length);
  assert.match(kit.said().at(-2)!, /Враховую\. Починаємо з легкого/);
  const [fact] = kit.store.listAbout();
  assert.deepEqual([fact!.topic, fact!.source, fact!.state], ["limits", "start", "now"]);
  kit.close();
});

test("the privacy question is answered and the same question stands again", async () => {
  const kit = linesKit();
  await kit.begin();
  assert.deepEqual(kit.labels(), ["Більше рухатися", "Краще спати", "Вивчити мову", "Ще не знаю", "Що буде з моїми словами"]);
  await kit.pick("privacy");
  assert.match(kit.said().at(-2)!, /моделі ШІ/);
  assert.equal(kit.last().text, "З чого почнемо?");
  assert.equal(kit.store.getIntake()?.goal, undefined);
  assert.equal(kit.labels().length, 4);
  kit.close();
});

test("ready measures fit a ready goal; for own words or none there is only help", async () => {
  for (const [goal, count] of [["move", 3], ["sleep", 3], ["language", 3], ["unknown", 1]] as const) {
    const kit = linesKit(); await kit.begin(); await kit.pick(goal);
    assert.equal(kit.labels().length, count, goal);
    assert.equal(kit.labels().at(-1), "Допоможи обрати");
    kit.close();
  }
  const kit = linesKit(); await kit.begin(); await kit.write("Навчитися плавати");
  assert.deepEqual(kit.labels(), ["Допоможи обрати"]);
  assert.equal(kit.store.getIntake()!.goal, "Навчитися плавати");
  kit.close();
});

test("health is asked for every goal; later stores nothing and asks for the gentler plan", async () => {
  const kit = linesKit();
  await kit.begin(); await kit.pick("language"); await kit.pick("talk");
  assert.equal(kit.open().step, "health");
  await kit.pick("tell");
  assert.match(kit.last().text, /Що саме болить/);
  await kit.pick("later");
  assert.equal(kit.store.listAbout().length, 0);
  assert.ok(kit.store.aboutTopics().every(({ state }) => state === "open"));
  assert.match(kit.said().at(-2)!, /з найлегшого/);
  await kit.pick("unknown"); await kit.pick("any");
  assert.match(kit.sent[0]!.text, /health: not answered, take the gentler plan/);
  assert.match(buildCoachContext(kit.store, { now: NOW }), /"health":"not answered, take the gentler plan"/);
  assert.deepEqual(kit.store.getIntake()!.inOwnWords, { minutes: "Не знаю", hour: "По-різному" });
  kit.close();
});

test("a bare no is no health fact; anything longer is; a fact told earlier is not undone", async () => {
  const kit = linesKit();
  await kit.begin(); await kit.pick("move"); await kit.pick("walk"); await kit.write("Ні.");
  assert.equal(kit.store.listAbout().length, 0);
  assert.equal(kit.store.getIntake()!.health, "nothing");
  kit.close();
  assert.ok(saysNothing("нічого") && !saysNothing("нічого, крім коліна") && !saysNothing("no knee bends"));
  const other = linesKit();
  other.store.rememberAbout({ topic: "limits", text: "no jumping" });
  await other.begin(); await other.pick("move"); await other.pick("walk"); await other.pick("nothing");
  assert.equal(other.store.aboutTopics().find(({ topic }) => topic === "limits")!.state, "known");
  other.close();
});

test("minutes and hours are understood in words, and what is not is kept as it was said", async () => {
  assert.deepEqual(minutesIn("25 хв"), { minutes: 20, exact: false });
  assert.deepEqual(minutesIn("пів години"), { minutes: 30, exact: true });
  assert.deepEqual(minutesIn("1 hour"), { minutes: 60, exact: true });
  for (const text of ["2 хвилини", "3 рази по 20 хв", "5 днів", "як вийде"]) assert.equal(minutesIn(text), undefined, text);
  assert.equal(clockIn("о 7:30"), 450); assert.equal(clockIn("8 вечора"), 1200); assert.equal(clockIn("at 7 pm"), 1140);
  for (const text of ["після роботи", "25:00", "7 або 8"]) assert.equal(clockIn(text), undefined, text);
  const kit = linesKit();
  await kit.begin(); await kit.pick("move"); await kit.pick("walk"); await kit.pick("nothing");
  await kit.write("25 хв"); await kit.write("о 18:30, після роботи");
  const { minutesPerDay, preferredTimes, inOwnWords } = kit.store.getIntake()!;
  assert.deepEqual({ minutesPerDay, preferredTimes, inOwnWords }, { minutesPerDay: 20, preferredTimes: undefined, inOwnWords: { minutes: "25 хв", hour: "о 18:30, після роботи" } });
  assert.match(buildCoachContext(kit.store, { now: NOW }), /після роботи/);
  kit.close();
});

test("it goes on from the first question without an answer; the old form's goal is not asked for again", async () => {
  const kit = linesKit();
  await kit.begin(); await kit.pick("move");
  const count = kit.lines().length;
  assert.deepEqual(await kit.begin(), await kit.begin());
  assert.equal(kit.lines().length, count);
  kit.close();
  const old = linesKit();
  old.store.setIntake({ goal: "Run 5 km", minutesPerDay: 30, preferredTimes: ["evening"], completedAt: 1 });
  const [early] = old.offerPlan();
  await old.begin();
  assert.equal(old.open().step, "measure");
  assert.equal(old.book().some(({ kind }) => kind === "plan" || kind === "proposal"), false, "nothing is offered before the health question");
  assert.equal((await old.call("POST", "/api/personal-coach/plan/start", { proposalIds: [early], inTalk: true }).catch((cause) => cause)).code, "conflict");
  await old.pick("choose"); await old.pick("nothing");
  assert.equal(old.sent.length, 1, "the rest was in the form");
  assert.equal(old.review.getProposal(early!)!.status, "expired");
  old.close();
  const done = linesKit({ complete: true });
  assert.equal((await done.begin()).id, "");
  assert.equal(done.lines().length, 0);
  done.close();
});

test("left half-way, on another day the question that waited is asked again and can be answered", async () => {
  const kit = linesKit();
  await kit.begin(); await kit.pick("move"); await kit.pick("walk"); await kit.pick("tell");
  const old = kit.open().id;
  kit.at(NOW + DAY);
  await kit.begin();
  assert.notEqual(kit.open().id, old);
  assert.equal(kit.open().step, "health", "health is not passed over");
  const count = kit.lines().length;
  await kit.begin();
  assert.equal(kit.lines().length, count);
  await kit.pick("nothing");
  kit.chat.fails = true;
  await kit.pick("15"); await kit.pick("morning");
  kit.at(NOW + 2 * DAY); kit.chat.fails = false;
  await kit.begin();
  assert.equal(kit.open().step, "plan-failed");
  await kit.pick("again");
  assert.equal(kit.sent.length, 1);
  kit.close();
});

test("the same answer twice, an answer to a closed line, and two tabs at once change nothing more", async () => {
  const kit = linesKit();
  await kit.begin();
  const line = kit.open().id;
  const first = await kit.talk("answer", { line, reply: "move", clientId: "same" });
  const count = kit.lines().length;
  assert.deepEqual(await kit.talk("answer", { line, reply: "move", clientId: "same" }), first);
  assert.deepEqual(await kit.talk("answer", { line: `line:${line}`, reply: "sleep", clientId: "other" }), first);
  assert.equal(kit.lines().length, count);
  assert.equal(kit.store.getIntake()!.goal, "Більше рухатися");
  const open = kit.open().id;
  await Promise.all([kit.talk("answer", { line: open, reply: "walk", clientId: "a" }), kit.talk("answer", { line: open, reply: "daily", clientId: "b" })]);
  assert.equal(kit.lines().filter(({ step }) => step === "measure-said").length, 1);
  await assert.rejects(kit.talk("answer", { line: kit.open().id, reply: "nonsense", clientId: "x" }), { code: "invalid-input" });
  await assert.rejects(kit.talk("answer", { line: "missing", reply: "move", clientId: "y" }), { code: "not-found" });
  await assert.rejects(kit.talk("answer", { line: kit.open().id, text: "x".repeat(301), clientId: "z" }), { code: "invalid-input" });
  await assert.rejects(kit.call("POST", "/api/personal-coach/talk/begin", {}, "foreign"), { code: "not-found" });
  assert.equal(kit.open().step, "health", "a refused answer leaves the question open");
  kit.close();
});

test("a plan request that does not go out is said, and tried again; a lost one is noticed on the next visit", async () => {
  const kit = linesKit();
  kit.chat.fails = true;
  await kit.toPlan();
  assert.equal(kit.open().text, "Не вийшло почати складати план.");
  assert.deepEqual(kit.labels(), ["Спробувати ще"]);
  kit.chat.fails = false;
  await kit.pick("again");
  assert.equal(kit.sent.length, 1);
  assert.equal(kit.last().step, "plan");
  const count = kit.lines().length;
  await kit.begin();
  assert.equal(kit.lines().length, count, "it is being made");
  kit.store.noteLine(kit.last().id, { sent: false });
  await kit.begin();
  assert.equal(kit.open().step, "plan-failed");
  kit.close();
});

test("a page opened while the request is on its way does not take it for lost", async () => {
  const kit = linesKit();
  await kit.begin(); for (const reply of ["move", "walk", "nothing", "15"]) await kit.pick(reply);
  let go = (): void => {};
  kit.chat.wait = new Promise<void>((done) => { go = done; });
  const last = kit.pick("morning");
  await new Promise((done) => setTimeout(done, 5));
  await kit.begin();
  assert.equal(kit.store.openLine(), undefined);
  go(); await last;
  assert.equal(kit.last().data.sent, true);
  kit.close();
});

test("the plan is one entry; starting it schedules nothing until the hour is chosen; pressed twice it starts once", async () => {
  const kit = linesKit();
  await kit.toPlan();
  const ids = kit.offerPlan();
  const plan = kit.book().filter(({ kind }) => kind === "plan" || kind === "proposal");
  assert.equal(plan.length, 1);
  assert.deepEqual(plan[0]!.data, {
    state: "waiting", goal: { title: "Walk 10 km", targetAt: NOW + 80 * DAY }, proposalIds: ids,
    practices: [{ title: "Balance", cadence: { kind: "daily" }, minutesOfDay: 480, minutes: 5 }, { title: "Flat walk", cadence: { kind: "weekly", days: [2, 4, 0] }, minutes: 15 }],
  });
  const first = await kit.start(ids);
  assert.equal(first.profile.onboardingState, "complete");
  assert.equal(kit.open().step, "when");
  const quiet = (): void => {
    assert.deepEqual(kit.store.moments().filter(({ enabled }) => enabled), []);
    assert.equal(nextOutreach(kit.store, kit.now()), undefined);
    assert.equal(nextPracticeNotice(kit.store, kit.now()), undefined);
    assert.equal(kit.store.profile().rhythm, undefined);
  };
  quiet();
  const second = await kit.start(ids);
  assert.deepEqual(second.line, first.line);
  assert.equal(kit.store.listRoutines().length, 2);
  assert.equal(kit.lines().filter(({ step }) => step === "when").length, 1);
  await kit.write("як тобі зручно");
  assert.match(kit.last().text, /Не можу зрозуміти годину/);
  quiet();
  const started = kit.book().filter(({ kind }) => kind === "plan" || kind === "proposal");
  assert.equal(started.length, 1);
  assert.equal(started[0]!.data!.state, "started");
  assert.equal(started[0]!.data!.startedAt, NOW);
  await kit.pick("morning");
  assert.equal(kit.last().text, "Писатиму щоранку о 08:00 і нагадуватиму перед практикою.");
  assert.deepEqual(kit.store.moments().filter(({ enabled }) => enabled), [{ kind: "morning", enabled: true, minuteOfDay: 480 }]);
  assert.ok(nextOutreach(kit.store, kit.now()));
  assert.equal(kit.book().filter(({ kind }) => kind === "plan").length, 1);
  kit.close();
});

test("a plan the coach is still at work on says so; after a restart it does not", async () => {
  const kit = linesKit();
  await kit.toPlan(); kit.offerPlan();
  const making = async (status: string): Promise<unknown> => {
    kit.rows[0]!.status = status as never;
    const { days } = (await kit.call("GET", "/api/personal-coach/standing/day?day=2026-12-21")).value;
    return days[0].entries.find(({ kind }: { kind: string }) => kind === "plan").data.making;
  };
  assert.deepEqual([await making("working"), await making("idle"), await making("unknown")], [true, undefined, undefined]);
  kit.close();
});

test("a changed plan takes the place of the first one, whole or in part", async () => {
  const kit = linesKit();
  await kit.toPlan();
  const [goal, daily, walk] = kit.offerPlan();
  kit.at(NOW + 60_000);
  const shorter = kit.store.createProposal({ type: "routine", payload: { title: "Flat walk", cadence: { kind: "daily" }, minutes: 5 } });
  const ids = (): unknown => kit.book().find(({ kind }) => kind === "plan")!.data!.proposalIds;
  assert.deepEqual(ids(), [goal, daily, shorter.id]);
  kit.at(NOW + 120_000);
  const again = kit.offerPlan();
  assert.deepEqual(ids(), again);
  await kit.start(again);
  assert.equal(kit.store.listGoals().length, 1);
  assert.deepEqual(kit.store.listProposals("pending"), []);
  assert.equal(kit.review.getProposal(walk!)!.status, "expired");
  assert.equal(kit.book().filter(({ kind }) => kind === "proposal").length, 0);
  kit.close();
});

test("evening, never and an hour of their own: each says what will happen and does just that", async () => {
  const chosen = async (answer: (kit: ReturnType<typeof linesKit>) => Promise<unknown>) => {
    const kit = linesKit();
    await kit.toPlan(); await kit.start(kit.offerPlan()); await answer(kit);
    const result = { text: kit.last().text, on: kit.store.moments().filter(({ enabled }) => enabled).map(({ kind, minuteOfDay }) => `${kind} ${minuteOfDay}`), rhythm: kit.store.profile().rhythm, prefs: kit.store.reminderPrefs() };
    kit.close();
    return result;
  };
  const evening = await chosen((kit) => kit.pick("evening"));
  assert.deepEqual([evening.on, evening.rhythm], [["evening 1260"], "active"]);
  assert.match(evening.text, /щовечора о 21:00/);
  const never = await chosen((kit) => kit.pick("never"));
  assert.deepEqual([never.on, never.rhythm, never.prefs.practiceLeadMinutes], [[], "off", null]);
  assert.equal(never.text, "Добре, писатиму лише у відповідь.");
  const early = await chosen((kit) => kit.write("о 6:30"));
  assert.deepEqual([early.on, early.prefs.quietHours], [["morning 390"], { startMinute: 1320, endMinute: 390 }], "quiet hours end with it");
  const late = await chosen((kit) => kit.write("11:00"));
  assert.match(late.text, /щодня об 11:00/);
});

test("everything forgotten begins anew", async () => {
  const kit = linesKit();
  await kit.toPlan();
  resetCoachData(kit.file);
  assert.equal(kit.lines().length, 0);
  assert.equal(kit.store.bookRecordsSince(), null);
  await kit.begin();
  assert.equal(kit.open().step, "goal");
  assert.equal(kit.store.profile().onboardingState, "started");
  kit.close();
});

test("lines are in the conversation: read by day, counted, found, with answers only while they wait", async () => {
  const kit = linesKit();
  await kit.begin(); await kit.pick("sleep");
  assert.equal(kit.store.bookRecordsSince(), kit.lines()[0]!.createdAt);
  const days = (await kit.call("GET", "/api/personal-coach/standing/day?day=2026-12-21")).value;
  const entries = JSON.stringify(days);
  assert.match(entries, /Краще спати/);
  const records = kit.book();
  assert.deepEqual(records.map(({ data }) => Boolean(data?.replies)), [false, false, false, true]);
  assert.equal(records[2]!.clientId, "c1");
  assert.equal(records[2]!.data, undefined);
  assert.equal(records[3]!.data!.own, true);
  kit.at(NOW + 1000);
  const found = (await kit.call("GET", "/api/personal-coach/standing/search?q=спати")).value;
  assert.equal(found.total, 1);
  kit.close();
});
