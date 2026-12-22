// The even pace of written words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextLength } from "../widgets/steady.ts";

const play = (text: string, writing: boolean, from = 0): string[] => {
  const steps: string[] = [];
  for (let shown = from, step = 0; step < 200; step += 1) {
    const next = nextLength(text, shown, 32, writing);
    if (next === shown) break;
    steps.push(text.slice(0, next));
    shown = next;
  }
  return steps;
};

test("words appear whole and catch up within a second", () => {
  const text = "Почнімо з десяти хвилин на день, а далі подивимось, як почувається коліно після прогулянки.";
  const steps = play(text, false);
  assert.equal(steps.at(-1), text);
  assert.ok(steps.length > 5 && steps.length < 32, String(steps.length));
  for (const step of steps.slice(0, -1)) assert.match(text.slice(step.length), /^\s/);
});

test("a word that may still grow waits, and nothing is ever taken back", () => {
  const steps = play("Гарний темп, продов", true);
  assert.equal(steps.at(-1), "Гарний темп,");
  assert.equal(nextLength("Гарний темп, продов", "Гарний темп,".length, 32, true), "Гарний темп,".length);
  assert.equal(play("Гарний темп, продовжуй", false, "Гарний темп,".length).at(-1), "Гарний темп, продовжуй");
  assert.deepEqual(play("Так", true), []);
  assert.deepEqual(play("Так", false), ["Так"]);
});
