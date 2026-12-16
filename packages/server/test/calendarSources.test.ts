import assert from "node:assert/strict";
import { test } from "node:test";
import type { CalendarSource } from "@polyth/plugins";
import { createCalendarSources } from "../src/calendarSources.ts";

const source = (id: string, label = id): CalendarSource => ({
  id,
  label,
  accounts: async () => [],
  listEvents: async () => ({ events: [], complete: true }),
});

test("calendar sources register, replace by id and leave with their registration", () => {
  const registry = createCalendarSources();
  const first = source("google", "first");
  const offFirst = registry.register(first);
  assert.deepEqual(registry.list().map((s) => s.label), ["first"]);
  assert.equal(registry.get("google"), first);

  const second = source("google", "second");
  const offSecond = registry.register(second);
  registry.register(source("outlook"));
  assert.deepEqual(registry.list().map((s) => s.label).sort(), ["outlook", "second"]);

  offFirst.dispose();
  assert.equal(registry.get("google"), second, "a stale dispose leaves the newer source");
  offSecond.dispose();
  assert.equal(registry.get("google"), undefined);
  assert.deepEqual(registry.list().map((s) => s.id), ["outlook"]);
});

test("a calendar source id is a plain lowercase id", () => {
  const registry = createCalendarSources();
  for (const id of ["", "Google", "a b", "__proto__", "x".repeat(65)]) {
    assert.throws(() => registry.register(source(id)), { code: "invalid-input" });
  }
  assert.deepEqual(registry.list(), []);
});
