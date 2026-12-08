import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCompletionIndex } from "../src/completionIndex.ts";

const NOW = Date.UTC(2026, 11, 8);
const DAY = 24 * 60 * 60 * 1000;
const said = (text: string, daysAgo = 0) => ({ text, at: NOW - daysAgo * DAY });

test("a phrase written twice completes; one written once does not", () => {
  const index = buildCompletionIndex([
    said("Перевір тести і зроби скриншоти до і після"),
    said("Перевір тести і зроби скриншоти до і після", 3),
    said("Онови документацію пакета"),
  ], NOW);
  assert.equal(index.complete("Перевір тести і "), "зроби скриншоти до і після");
  assert.equal(index.complete("Перевір тести і"), " зроби скриншоти до і після", "a whole word under the caret continues after a space");
  assert.equal(index.complete("Перевір тес"), "ти і зроби скриншоти до і після", "a word under the caret is finished first");
  assert.equal(index.complete("спершу перевір тести і "), "зроби скриншоти до і після", "matching ignores case and what came earlier");
  assert.equal(index.complete("Онови "), "", "seen once: not a habit yet");
  assert.equal(index.complete(""), "");
  assert.equal(index.complete("П"), "", "one letter never guesses a prompt's first word");
});

test("a continuation needs a clear lead, and recent use outweighs old use", () => {
  const split = buildCompletionIndex([
    said("запусти тести"), said("запусти тести"),
    said("запусти збірку"), said("запусти збірку"),
    said("запусти лінтер"),
  ], NOW);
  assert.equal(split.complete("запусти "), "", "no continuation has half of what followed");
  const recent = buildCompletionIndex([
    said("запусти тести", 200), said("запусти тести", 200), said("запусти тести", 200),
    said("запусти збірку", 1), said("запусти збірку", 2),
  ], NOW);
  assert.equal(recent.complete("запусти "), "збірку");
});

test("a completion stays on one sentence, is at most eight words, and only the last line counts", () => {
  const long = "один два три чотири п'ять шість сім вісім дев'ять десять одинадцять";
  const index = buildCompletionIndex([said(long), said(long), said("Зроби коміт. Потім пуш"), said("Зроби коміт. Потім пуш")], NOW);
  assert.equal(index.complete("один "), "два три чотири п'ять шість сім вісім дев'ять");
  assert.equal(index.complete("Зроби "), "коміт.");
  assert.equal(index.complete("щось інше\nЗроби "), "коміт.");
});

test("commands, quotes, code and key-like words are neither learned nor completed", () => {
  const key = "sk-" + "a".repeat(40);
  const index = buildCompletionIndex([
    said(`/compact now please`), said(`/compact now please`),
    said("> цитата тут була"), said("> цитата тут була"),
    said("```\nnpm run build\n```"), said("```\nnpm run build\n```"),
    said(`токен ${key} збережи`), said(`токен ${key} збережи`),
  ], NOW);
  assert.equal(index.complete("/compact "), "");
  assert.equal(index.complete("now "), "");
  assert.equal(index.complete("цитата "), "");
  assert.equal(index.complete("npm "), "");
  assert.equal(index.complete("токен "), "", "a continuation never passes through a key-like word");
});

test("a dismissed continuation is not offered", () => {
  const index = buildCompletionIndex([said("зроби коміт"), said("зроби коміт")], NOW);
  assert.equal(index.complete("зроби ", (suggestion) => suggestion === "коміт"), "");
});
