import assert from "node:assert/strict";
import { test } from "node:test";
import { firstSentence, resultLine } from "../src/result.ts";

test("the result a report names wins over how it begins, in either language", () => {
  assert.equal(resultLine("I looked at the queue.\n\nResult: The queue no longer stalls after a restart."), "The queue no longer stalls after a restart.");
  assert.equal(resultLine("Звіт нижче.\n\n**Результат:** Чат відкривається за 0,4 с замість 2 с."), "Чат відкривається за 0,4 с замість 2 с.");
  assert.equal(resultLine("- **Result**: `npm test` is green"), "npm test is green");
});

test("the word may stand alone, with what came of it on the next line", () => {
  assert.equal(resultLine("Looked at it.\n\n**Result:**\n\nThe queue no longer stalls."), "The queue no longer stalls.");
  assert.equal(resultLine("The queue no longer stalls.\n\nResult:"), "The queue no longer stalls.");
  assert.equal(resultLine("Done.\r\nResult: The queue no longer stalls.\r\n"), "The queue no longer stalls.");
});

test("marks of Markdown go, and what only looks like one stays", () => {
  assert.equal(resultLine("Result: see [the page](https://example.com/a_(b)) and ![a chart](x.png) *now*, _please_"), "see the page and now, please");
  assert.equal(resultLine("Result: `*.test.ts` files and 2 * 3 * 4 stay, so does a_name_here"), "*.test.ts files and 2 * 3 * 4 stay, so does a_name_here");
  assert.equal(firstSentence("<details>\n<summary>Log</summary>\nThe login form works on phones again."), "The login form works on phones again.");
});

test("a report of any shape and length is read at once", () => {
  const many = 200_000;
  const started = performance.now();
  for (const text of [
    "![".repeat(many), "![](".repeat(many), "[a](".repeat(many), `[](${"()".repeat(many)}`, "<a".repeat(many), " *a".repeat(many), " _a".repeat(many),
    `Result:${"*".repeat(many)}\u2028`, `Result:!${"*".repeat(many)}\u2028`, `Result:${" ".repeat(many)}`, `${"*".repeat(many)}Result`, `${".".repeat(many)}a`, `Done${" ".repeat(many)}`,
  ]) { resultLine(text); firstSentence(text); }
  // Read twice over, one of them alone would take longer than this.
  assert.ok(performance.now() - started < 3_000, `${Math.round(performance.now() - started)} ms`);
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
