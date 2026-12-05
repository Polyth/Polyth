// The block follows the activity thread look and the design system. happy-dom
// does not load the package's CSS, so the look is pinned on declared rules.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { teamTasksLocales } from "../src/i18n/index.ts";

const css = (await readFile(new URL("../widgets/styles.css", import.meta.url), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");

test("the block declares no plate, outline or shadow, and only canonical tokens", () => {
  const block = /(?:^|\})\s*\.team-task\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.ok(block, "the block has its own rule");
  assert.doesNotMatch(block, /background|border|box-shadow|outline/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  assert.doesNotMatch(css, /border-radius:\s*\d/);
  assert.doesNotMatch(css, /box-shadow/);
  assert.doesNotMatch(css, /var\(--(?:radius|radius-(?:sm|md|lg|xl)|surface-\d|fg|danger|warning|success|info|border-subtle)\)/);
  assert.deepEqual(
    [...css.matchAll(/font-weight:\s*(\d+)/g)].map((match) => match[1]).filter((weight) => !["400", "550", "600", "650"].includes(weight!)),
    [],
  );
});

test("one filled button at most", async () => {
  const block = await readFile(new URL("../widgets/TaskBlock.tsx", import.meta.url), "utf8");
  assert.equal([...block.matchAll(/variant="primary"/g)].length, 1);
});

test("every locale has every message with the same placeholders", () => {
  const english = teamTasksLocales.en!;
  const locales = Object.entries(teamTasksLocales);
  assert.equal(locales.length, 12);
  const slots = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
  for (const [locale, messages] of locales) {
    assert.deepEqual(Object.keys(messages!).sort(), Object.keys(english).sort(), locale);
    for (const [key, text] of Object.entries(messages!)) {
      assert.ok(text.trim(), `${locale} ${key}`);
      assert.deepEqual(slots(text), slots(english[key as keyof typeof english]!), `${locale} ${key}`);
    }
  }
});
