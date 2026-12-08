import test from "node:test";
import assert from "node:assert/strict";
import { namedAfterServer } from "../src/routes/spaces.ts";

const space = (id: string, name: string, isDefault = false) => ({ id, name, isDefault });

test("the default Space that was never renamed is called by the server's name", () => {
  const listed = namedAfterServer([space("a", "Personal", true), space("b", "Work")], "worker");
  assert.deepEqual(listed.map((s) => s.name), ["worker", "Work"]);
});

test("a renamed default Space, an unnamed server or two unnamed defaults keep their names", () => {
  assert.equal(namedAfterServer([space("a", "Home", true)], "worker")[0]!.name, "Home");
  assert.equal(namedAfterServer([space("a", "Personal", true)], "")[0]!.name, "Personal");
  const two = namedAfterServer([space("a", "Personal", true), space("b", "Personal", true)], "worker");
  assert.deepEqual(two.map((s) => s.name), ["Personal", "Personal"]);
  // Only the default one: a Space someone created and called "Personal" stays.
  assert.equal(namedAfterServer([space("a", "Personal")], "worker")[0]!.name, "Personal");
});
