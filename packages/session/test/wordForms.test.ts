import assert from "node:assert/strict";
import test from "node:test";
import { findWords, foldSearchText, foldedText, wholeWords } from "../src/searchText.ts";
import { wordForms } from "../src/wordForms.ts";

const finds = (term: string, text: string): string[] => {
  const folded = foldSearchText(text);
  return wordForms(foldSearchText(term))(folded, true).map(([start, end]) => text.slice(start, end));
};

test("a Ukrainian word is found in its other forms", () => {
  for (const [term, ...forms] of [
    ["сходами", "сходи", "сходів", "сходах", "Сходи"],
    ["коліно", "коліна", "коліном", "коліні", "колінами"],
    ["вагою", "вага", "вагу", "ваги", "Вага"],
    ["вага", "вагою", "вагу", "ваги", "ваг"],
    ["нога", "ногу", "ноги", "ногами", "ніг"],
    ["біль", "болю", "болем", "болить", "боліло", "болі"],
    ["болю", "біль", "болить"],
    ["ніч", "ночі", "ночами"],
    ["сон", "сну", "сном", "сни", "снів"],
    ["день", "дня", "дні", "днів"],
    ["тиждень", "тижня", "тижні", "тижнями"],
    ["тижня", "тиждень", "тижнів"],
    ["сну", "сон", "сном"],
    ["дні", "день", "дня"],
    ["книгами", "книга", "книгу", "книг"],
    ["пробіжка", "пробіжки", "пробіжок", "пробіжку"],
    ["практики", "практика", "практик", "практикою"],
    ["робити", "робила", "робив", "робить"],
    ["займатися", "займаюся", "займалася", "займався"],
    ["англійська", "англійською", "англійської"],
    ["п’ять", "п'ять", "пʼятьма"],
  ] as const) {
    for (const form of forms) assert.deepEqual(finds(term, `ось ${form}, так`), [form], `${term} → ${form}`);
  }
});

test("a word that only begins alike is left alone", () => {
  for (const [term, ...others] of [
    ["вага", "вагон", "вагітність"],
    ["вода", "водопад"],
    ["мета", "метро"],
    ["нога", "ногтів"],
    ["сходами", "сходжу"],
    ["сон", "снідати"],
  ] as const) {
    for (const other of others) assert.deepEqual(finds(term, `ось ${other}`), [], `${term} ↛ ${other}`);
  }
});

test("what is being typed finds words that begin so, in any language", () => {
  assert.deepEqual(finds("колі", "Моє коліно"), ["коліно"]);
  assert.deepEqual(finds("knee", "Both knees hurt"), ["knees"]);
  assert.deepEqual(finds("messages", "one message"), ["message"]);
  assert.deepEqual(finds("10", "10 км, 100 кроків"), ["10", "100"]);
  assert.deepEqual(finds("ано", "коліано"), [], "never from the middle of a word");
});

test("a phrase is found as it is written, and only the first is needed to match", () => {
  assert.deepEqual(finds("праве коліно", "Моє праве коліно болить"), ["праве коліно"]);
  assert.equal(wordForms("сон")("сон і сон").length, 1);
  assert.equal(wordForms("сон")("сон і сон", true).length, 2);
});

test("marks grow to whole words and join when they meet", () => {
  const text = "м'яч і м'ячик, біг-біг";
  assert.deepEqual(wholeWords(text, [[2, 4], [9, 10]]).map((range) => text.slice(...range)), ["м'яч", "м'ячик"]);
  assert.deepEqual(wholeWords("пробіжка", [[0, 3], [4, 6]]), [[0, 8]]);
  assert.deepEqual(wholeWords("a b", [[0, 3]]), [[0, 3]]);
});

test("texts are found by a form of every word, else inside longer words, else by the nearest", () => {
  const items = ["Болить коліно, коли йду сходами", "Наколінник допоміг", "Сон був добрий"].map(foldedText);
  const found = (query: string) => {
    const result = findWords(items, query.split(" "));
    return { texts: result.items.map((item) => { const { snippet, ranges } = result.excerpt(item.text); return ranges.map((range) => snippet.slice(...range)); }), close: result.close };
  };
  assert.deepEqual(found("коліна сходи"), { texts: [["коліно", "сходами"]], close: undefined });
  assert.deepEqual(found("інник"), { texts: [["Наколінник"]], close: undefined });
  assert.deepEqual(found("каліно"), { texts: [["коліно"]], close: ["коліно"] });
  assert.deepEqual(found("велосипед"), { texts: [], close: undefined });
});
