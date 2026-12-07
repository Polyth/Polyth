import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextSourceReport } from "@polyth/plugins";
import { EMPTY_POLICY, type ContextProfile } from "../src/types.ts";
import { normalizePolicy } from "../src/store.ts";
import {
  addProfile,
  groupByOwner,
  removeProfile,
  sourceCost,
  stateIn,
  totalCost,
  withAssignment,
  withOwnerRule,
  withSourceRule,
} from "../widgets/model.ts";

const source = (id: string, owner: string, kind: ContextSourceReport["kind"], chars: number, extra: Partial<ContextSourceReport> = {}): ContextSourceReport =>
  ({ id, kind, owner, title: id, chars, deferredChars: 0, locked: false, lazy: kind === "tool", state: "on", ...extra });

const sources = [
  source("behavior:custom", "person", "behavior", 300),
  source("behavior:privacy", "polyth", "behavior", 1000, { locked: true }),
  source("todos.tool", "todos", "tool", 900),
  source("todos.skill", "todos", "skill", 200, { deferredChars: 3000 }),
  source("google.send", "google", "tool", 2000),
  // The server has this one lazy already: its full size is the two together.
  source("google.read", "google", "tool", 13, { deferredChars: 1487, state: "lazy", title: "google_read" }),
];
const profile = (rules: ContextProfile["rules"]): ContextProfile => ({ id: "lean", name: "Lean", rules });

test("a profile's state follows the server: locked stays on, only tools go lazy", () => {
  const lean = profile({ "kind:tool": "lazy", "kind:behavior": "off", "owner:todos": "lazy" });
  assert.equal(stateIn(lean, sources[1]!), "on", "locked");
  assert.equal(stateIn(lean, sources[0]!), "off");
  assert.equal(stateIn(lean, sources[2]!), "lazy");
  assert.equal(stateIn(lean, sources[3]!), "on", "a skill cannot be lazy");
  assert.equal(stateIn(undefined, sources[4]!), "on");
});

test("a tool costs its full schema when on, its name when lazy, nothing when off", () => {
  assert.deepEqual(sourceCost(sources[5]!, "on"), { chars: 1500, deferredChars: 0, savedChars: 0 });
  assert.deepEqual(sourceCost(sources[5]!, "lazy"), { chars: 13, deferredChars: 1487, savedChars: 0 });
  assert.deepEqual(sourceCost(sources[5]!, "off"), { chars: 0, deferredChars: 0, savedChars: 1500 });
  assert.deepEqual(sourceCost(sources[3]!, "on"), { chars: 200, deferredChars: 3000, savedChars: 0 });
  assert.deepEqual(sourceCost(sources[3]!, "off"), { chars: 0, deferredChars: 0, savedChars: 200 });
});

test("groups lead with the person's text and the server, then the heaviest package", () => {
  const groups = groupByOwner(sources, profile({ "owner:google": "lazy", "todos.tool": "off" }));
  assert.deepEqual(groups.map((group) => group.owner), ["person", "polyth", "todos", "google"]);
  const google = groups[3]!;
  assert.equal(google.state, "lazy");
  assert.equal(google.chars, "google.send".length + 2 + 13);
  assert.equal(groups[2]!.state, "mixed");
  assert.equal(groups[1]!.locked, true);
  assert.deepEqual(totalCost(groups), {
    chars: 300 + 1000 + google.chars + 200,
    deferredChars: google.deferredChars + 3000,
    savedChars: 900,
  });
});

test("rule edits keep profiles short and always produce a policy the server accepts", () => {
  const lean = profile({ "kind:tool": "lazy" });
  assert.deepEqual(withSourceRule(lean, sources[2]!, "lazy").rules, { "kind:tool": "lazy" }, "a rule that repeats the kind rule is not stored");
  assert.deepEqual(withSourceRule(lean, sources[2]!, "on").rules, { "kind:tool": "lazy", "todos.tool": "on" });
  const owner = withOwnerRule(withSourceRule(lean, sources[2]!, "on"), "todos", sources, "off");
  assert.deepEqual(owner.rules, { "kind:tool": "lazy", "owner:todos": "off" }, "the owner rule replaces its sources' rules");

  const added = addProfile(EMPTY_POLICY, "Lean", lean)!;
  assert.equal(added.id, "profile-1");
  let policy = withAssignment(withAssignment(added.policy, "projects", "p1", "profile-1"), "harnesses", "pi", "profile-1");
  policy = { ...policy, assignments: { ...policy.assignments, space: "profile-1" } };
  assert.doesNotThrow(() => normalizePolicy(policy));
  assert.deepEqual(withAssignment(policy, "projects", "p1", "").assignments.projects, {});

  const removed = removeProfile(policy, "profile-1");
  assert.deepEqual(removed.assignments, { space: "full", projects: {}, harnesses: {} });
  assert.doesNotThrow(() => normalizePolicy(removed));
});
