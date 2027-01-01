import assert from "node:assert/strict";
import { test } from "node:test";
import { firstSentence, resultLine } from "../src/result.ts";

test("the result a report names wins over how it begins, in either language", () => {
  assert.equal(resultLine("I looked at the queue.\n\nResult: The queue no longer stalls after a restart."), "The queue no longer stalls after a restart.");
  assert.equal(resultLine("Звіт нижче.\n\n**Результат:** Чат відкривається за 0,4 с замість 2 с."), "Чат відкривається за 0,4 с замість 2 с.");
  assert.equal(resultLine("- **Result**: `npm test` is green"), "npm test is green");
});

test("without one, the first sentence that says something is taken", () => {
  assert.equal(firstSentence("Done. The sidebar keeps its width now. Tests pass."), "Done. The sidebar keeps its width now.");
  assert.equal(firstSentence("## Report\n\n| a | b |\n\nFixed the [login form](https://example.com/x) on **phones**."), "Fixed the login form on phones.");
  assert.equal(firstSentence("```ts\nconst a = 1;\n```\nThe type was wrong:"), "The type was wrong");
});

test("a long sentence is cut at a word, and nothing to say says nothing", () => {
  const long = firstSentence(`The ${"very ".repeat(60)}long one.`)!;
  assert.ok(long.length <= 180 && long.endsWith("very…"), long);
  assert.equal(firstSentence("```\nonly code\n```"), undefined);
  assert.equal(resultLine(""), undefined);
});
