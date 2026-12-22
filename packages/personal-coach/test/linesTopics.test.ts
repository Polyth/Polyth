// One topic asked about, both languages, and what the model hears of the set words.
import test from "node:test";
import assert from "node:assert/strict";
import { COACH_ABOUT_TOPICS, isAboutGuardTopic } from "../src/about.ts";
import { en } from "../src/i18n/en.ts";
import { uk } from "../src/i18n/uk.ts";
import { buildCoachStateBlock, COACH_STATE_MAX_CHARS, sendToCoachThread } from "../src/thread.ts";
import { DAY, linesKit, NOW } from "./linesKit.ts";
import { COACH_PROJECT } from "./projectHarness.ts";

test("every topic is asked about in both languages, with a way past it", async () => {
  for (const locale of ["uk", "en"]) {
    const kit = linesKit({ complete: true, locale });
    const asked = new Set<string>();
    for (const topic of COACH_ABOUT_TOPICS) {
      await kit.talk("ask", { topic });
      const line = kit.open();
      assert.equal(line.step, `ask:${topic}`);
      assert.doesNotMatch(line.text, /coach\.|\{/);
      assert.equal(/[а-яі]/i.test(line.text), locale === "uk", line.text);
      asked.add(line.text);
      assert.deepEqual((line.data.replies as Array<{ id: string }>).map(({ id }) => id), [...(isAboutGuardTopic(topic) ? ["nothing"] : []), "later", "never"]);
      await kit.talk("ask", { topic });
      assert.equal(kit.open().id, line.id);
    }
    assert.equal(asked.size, COACH_ABOUT_TOPICS.length);
    kit.close();
  }
});

test("later changes nothing, never and nothing are kept, and nothing does not undo what was told", async () => {
  const kit = linesKit({ complete: true });
  const state = (topic: string) => kit.store.aboutTopics().find((view) => view.topic === topic)!.state;
  await kit.talk("ask", { topic: "sleep" }); await kit.pick("later");
  assert.equal(state("sleep"), "open");
  await kit.talk("ask", { topic: "sleep" }); await kit.pick("never");
  assert.equal(state("sleep"), "never");
  assert.equal(kit.last().text, "Добре, не питатиму.");
  await kit.talk("ask", { topic: "medicines" }); await kit.pick("never");
  assert.match(kit.last().text, /обиратиму легше/);
  await kit.talk("ask", { topic: "allergies" }); await kit.pick("nothing");
  assert.equal(state("allergies"), "nothing");
  kit.store.rememberAbout({ topic: "injuries", text: "an old knee injury" });
  await kit.talk("ask", { topic: "injuries" }); await kit.pick("nothing");
  assert.equal(state("injuries"), "known");
  await assert.rejects(kit.talk("ask", { topic: "weather" }), { code: "invalid-input" });
  kit.close();
});

test("their own words about a topic go to the coach, who has heard the question; the line waits no more", async () => {
  const kit = linesKit({ complete: true });
  await kit.talk("ask", { topic: "sleep" });
  await assert.rejects(kit.write("Погано"), { code: "invalid-input" });
  const send = (text: string) => sendToCoachThread(kit.store, kit.sessions, { space: kit.space, projectId: COACH_PROJECT, text, now: kit.now(), seen: new Map() });
  await send("Погано, прокидаюся о четвертій");
  assert.equal(kit.store.openLine(), undefined);
  assert.match(kit.sent[0]!.text, /"said":\[\{"by":"coach","text":"Як тобі зазвичай спиться/);
  assert.equal(kit.sent[0]!.displayText, "Погано, прокидаюся о четвертій");
  kit.close();
});

test("a question of the beginning stays open while the coach is asked about it; an unanswered hurt is written down first", async () => {
  const kit = linesKit();
  const send = (text: string) => sendToCoachThread(kit.store, kit.sessions, { space: kit.space, projectId: COACH_PROJECT, text, now: kit.now(), seen: new Map() });
  await kit.begin();
  await send("А що ти вмієш?");
  assert.equal(kit.open().step, "goal");
  kit.close();
  const hurt = linesKit({ complete: true });
  const walk = hurt.store.createRoutine({ title: "Walk", cadence: { kind: "daily" }, minutes: 10 });
  await hurt.talk("hurts", { itemKind: "routine", itemId: walk.id });
  await sendToCoachThread(hurt.store, hurt.sessions, { space: hurt.space, projectId: COACH_PROJECT, text: "Коліно", now: hurt.now(), seen: new Map() });
  assert.equal(hurt.store.openLine(), undefined);
  assert.deepEqual(hurt.store.listPracticeHolds({ activeOnly: true }).map(({ itemId, scope }) => [itemId, scope]), [[walk.id, "today"]]);
  assert.match(hurt.sent[0]!.text, /"about":"Walk"/);
  hurt.close();
});

test("the state tells the last words of a day, and health limits outlive them when there is no room", () => {
  const kit = linesKit({ complete: true });
  kit.store.sayLine({ side: "you", step: "old-said", text: "said long ago" });
  kit.at(NOW + 2 * DAY);
  for (let n = 1; n <= 8; n += 1) kit.store.sayLine({ side: n % 2 ? "them" : "you", step: "x", text: `word ${n}` });
  const block = buildCoachStateBlock(kit.store, kit.now());
  assert.doesNotMatch(block, /long ago|word 2"/);
  assert.match(block, /"word 3".*"word 8"/);
  const limits = Array.from({ length: 6 }, (_, n) => `no jumping ${n} ${"because of the knee ".repeat(7)}`.trim());
  for (const text of limits) kit.store.rememberAbout({ topic: "limits", text });
  for (let n = 0; n < 6; n += 1) kit.store.sayLine({ side: "you", step: "x", text: "long ".repeat(50).trim(), data: { about: "a practice with quite a long name, and the step where it hurt" } });
  const full = buildCoachStateBlock(kit.store, kit.now());
  assert.ok(full.length <= COACH_STATE_MAX_CHARS, String(full.length));
  for (let n = 0; n < 6; n += 1) assert.match(full, new RegExp(`no jumping ${n}`));
  assert.doesNotMatch(full, /"said"/);
  kit.close();
});

test("both languages have every line, with the same places to fill", () => {
  const mine = (catalog: Record<string, unknown>): string[] => Object.keys(catalog).filter((key) => /^coach\.(line|beginning)\./.test(key)).sort();
  assert.deepEqual(mine(uk), mine(en));
  const places = (value: unknown): string[] => [...JSON.stringify(value).matchAll(/\{(\w+)\}/g)].map(([, name]) => name!).sort();
  for (const key of mine(en)) {
    assert.deepEqual(places((uk as Record<string, unknown>)[key]), places((en as Record<string, unknown>)[key]), key);
    assert.ok(String((uk as Record<string, unknown>)[key]).trim(), key);
  }
  assert.ok(mine(en).length > 80);
});
