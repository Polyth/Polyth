import test from "node:test";
import assert from "node:assert/strict";
import { settingsChangeLines, settingsChangePlace, type JsonValue, type SettingsChangeRow } from "../src/index.ts";

const line = (row: Omit<SettingsChangeRow, "title">): string => settingsChangeLines({ area: "", page: "", rows: [{ title: "It", ...row }] })[0]!;

test("a change reads as what was and what becomes", () => {
  const cases: Array<[before: JsonValue | undefined, after: JsonValue | undefined, text: string]> = [
    [false, true, "off → on"],
    [null, "#ff0000", "not set → #ff0000"],
    ["dark", "", "dark → not set"],
    // A list says what it gains and loses, so a long one stays readable.
    [["a", "b", "c"], ["a", "c", "d"], "+ d; − b"],
    [null, ["a"], "+ a"],
    [["a"], [], "− a"],
    [["a", "b"], ["b", "a"], "a, b → b, a"],
    [[{ path: "/", write: false }], [{ path: "/", write: true }], "+ path: /, write: on; − path: /, write: off"],
    // An object says which of its values differ.
    [{ a: 1, b: 2 }, { a: 1, b: 3, c: [] }, "b: 2 → 3; c: not set → none"],
    // Part of a new entry, and an entry that goes.
    [undefined, "Deploy", "+ Deploy"],
    ["Deploy", undefined, "− Deploy"],
  ];
  for (const [before, after, text] of cases) {
    assert.equal(line({ ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) }), `It: ${text}`);
  }
});

test("the place is named from the page inwards", () => {
  assert.equal(settingsChangePlace({ area: "monitoring", page: "Monitoring", item: "web-1", rows: [] }), "Monitoring, web-1");
});
