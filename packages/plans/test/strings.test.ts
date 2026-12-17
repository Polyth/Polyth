import assert from "node:assert/strict";
import { test } from "node:test";
import { TABLES, plansStrings } from "../widgets/strings.ts";

const tables = TABLES as Record<string, Record<string, string>>;
const english = tables.en!;
const keys = Object.keys(english).sort();
const placeholders = (value: string): string[] => [...value.matchAll(/\{(\w+)\}/gu)].map((m) => m[1]!).sort();

test("every table has exactly the keys of en", () => {
  for (const [id, table] of Object.entries(tables)) {
    assert.deepEqual(Object.keys(table).sort(), keys, id);
  }
});

test("every value keeps the English placeholders", () => {
  for (const [id, table] of Object.entries(tables)) {
    for (const key of keys) {
      assert.deepEqual(placeholders(table[key]!), placeholders(english[key]!), `${id}.${key}`);
    }
  }
});

test("resolves region and language prefixes", () => {
  assert.equal(plansStrings("zh")("title"), "计划");
  assert.equal(plansStrings("uk-UA")("title"), "Плани");
});
