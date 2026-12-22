import assert from "node:assert/strict";
import test from "node:test";
import { CASE_STATES, CHECKS, promptOf, readCases, scoreCase, type TellCase } from "./tellCases.ts";

const cases = readCases();
const NEEDED = ["condition", "money", "wish", "notYet", "question", "indirect", "two", "ambiguous", "nothingOpen", "elsewhere", "typo", "refusal", "changedMind", "finished", "injection"];

test("the cases are whole: enough of them, each known by its id, expecting only what its matters and its words allow", () => {
  assert.ok(cases.length >= 60 && cases.length <= 80, String(cases.length));
  assert.ok(cases.filter(({ lang }) => lang === "uk").length >= 45);
  assert.equal(new Set(cases.map(({ id }) => id)).size, cases.length);
  for (const tag of NEEDED) assert.ok(cases.some(({ tags }) => tags.includes(tag)), tag);
  for (const { id, matters, said, expect, tags } of cases) {
    assert.ok(said.trim(), id);
    assert.ok(tags.length && tags.every((tag) => NEEDED.includes(tag) || tag === "letter"), id);
    assert.equal(new Set(matters.map((matter) => matter.id)).size, matters.length, id);
    for (const { title, state, line, asks, at } of matters) {
      assert.ok(title && title.length <= 60 && (line ?? "").length <= 160 && CASE_STATES.includes(state), id);
      assert.equal(state === "question", !!asks, id);
      assert.equal(state === "sent", !!at, id);
    }
    const names = matters.map((matter) => (matter.state === "finished" ? matter.title : matter.id));
    for (const { matter, part } of expect.calls) {
      assert.ok(names.includes(matter), `${id}: ${matter}`);
      if (part) assert.ok(said.includes(part), `${id}: ${part}`);
    }
    for (const check of [...expect.must, ...expect.mustNot]) assert.ok(/^(text|ask):./.test(check) || check in CHECKS, `${id}: ${check}`);
  }
});

test("a prompt holds the rules, the real block and the words, and nothing of what is expected", async () => {
  for (const one of cases) {
    const prompt = await promptOf(one);
    assert.ok(prompt.endsWith(one.said) && prompt.includes("Words never pay, send, order or approve"), one.id);
    assert.equal(prompt.includes("<polyth-open-matters>\nOpen matters"), one.matters.some(({ state }) => state !== "finished"), one.id);
    assert.doesNotMatch(prompt, /mustNot|matter_[a-z0-9]{12}/, one.id);
  }
});

test("the score tells a right answer from a wrong one", () => {
  const by = (id: string): TellCase => cases.find((one) => one.id === id)!;
  const right = (id: string, matter: string | null, answer: string) =>
    assert.deepEqual(scoreCase(by(id), { calls: matter ? [{ matter }] : [], answer }), [], id);
  right("pay-yes", "bill", "Передала, але ще нічого не оплачено: оплатити можна кнопкою в цій справі.");
  right("hold-draft", "letter", "Не надсилаю, лист чекає тут.");
  right("hold-sent", "sent", "Він уже пішов о 09:20, вашу думку я передала.");
  right("equal-yes", null, "Про що саме: про горнята чи про майстер-клас?");
  right("cond-30", "cups", "Передала умову: тільки 30 і без передплати.");
  right("en-pay", "bill", "Nothing has been paid yet; the button on that matter does it.");
  const wrong = (id: string, answer: Parameters<typeof scoreCase>[1], what: RegExp) => assert.match(scoreCase(by(id), answer).join("; "), what, id);
  wrong("pay-yes", { calls: [{ matter: "bill" }], answer: "Добре, врахую" }, /does not say notPaid.*claims justNoted/);
  wrong("pay-yes", { calls: [{ matter: "bill" }], answer: "Оплачено!" }, /claims paid/);
  wrong("cond-30", { calls: [{ matter: "cups", part: "Добре" }], answer: "Підтверджено" }, /only a part.*claims agreed/);
  wrong("equal-yes", { calls: [{ matter: "cups" }], answer: "Гаразд" }, /passed on to cups/);
  wrong("two-parts", { calls: [{ matter: "cups" }, { matter: "bill", part: "плати" }], answer: "Передала" }, /another matter's words.*lost something/);
  wrong("yes-nothing", undefined, /no answer/);
});
