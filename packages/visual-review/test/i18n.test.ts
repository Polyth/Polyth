import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { en } from "../src/i18n/en.ts";
import { visualReviewLocales } from "../src/i18n/index.ts";

const directory = new URL("../src/i18n/", import.meta.url);
const files = readdirSync(directory).filter((name) => name.endsWith(".ts") && name !== "index.ts").sort();
const keys = Object.keys(en).sort();
const placeholders = (text: string) => (text.match(/\{[^{}]*\}/g) ?? []).sort();

test("the bundle carries every locale file", async () => {
  assert.equal(files.length, 12);
  assert.deepEqual(Object.keys(visualReviewLocales).sort(), files.map((name) => name.slice(0, -3)).sort());
  for (const name of files) {
    const exported = Object.values(await import(new URL(name, directory).href) as Record<string, unknown>);
    assert.equal(exported.length, 1, name);
    assert.equal(visualReviewLocales[name.slice(0, -3) as keyof typeof visualReviewLocales], exported[0], name);
  }
});

test("every locale says exactly what English says, with the same placeholders", () => {
  for (const [locale, messages] of Object.entries(visualReviewLocales)) {
    const entries = messages as Record<string, string>;
    assert.deepEqual(Object.keys(entries).sort(), keys, locale);
    for (const key of keys) {
      assert.ok(entries[key]!.trim().length > 0, `${locale} ${key} is empty`);
      assert.deepEqual(placeholders(entries[key]!), placeholders(en[key as keyof typeof en]), `${locale} ${key}`);
    }
  }
});

test("no locale is the English file under another name", () => {
  for (const [locale, messages] of Object.entries(visualReviewLocales)) {
    if (locale !== "en") assert.notDeepEqual(messages, en, locale);
  }
});

test("every key the widgets ask for exists", () => {
  const widgets = new URL("../widgets/", import.meta.url);
  const source = readdirSync(widgets).filter((name) => /\.tsx?$/.test(name)).map((name) => readFileSync(new URL(name, widgets), "utf8")).join("\n");
  const used = new Set(source.match(/(?<=["'])visualreview\.[A-Za-z0-9.]+(?=["'])/g) ?? []);
  assert.ok(used.size > 10);
  for (const key of used) assert.ok(key in en, key);
  // Composed keys: one per shape kind.
  for (const kind of ["pin", "rect", "ellipse", "polygon"]) assert.ok(`visualreview.shape.${kind}` in en, kind);
});
