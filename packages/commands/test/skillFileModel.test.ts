// What the editor's skill list shows and what one click on a place asks for.
import test from "node:test";
import assert from "node:assert/strict";
import type { SkillFolderCopyDto, SkillFolderDto } from "@polyth/contracts/capability-installations";
import {
  EVERYWHERE, afterChange, changedPlace, hasOlderCopy, installs, listedProjects, mayBelongToSkill, takenPlace, toggled, worksIn,
} from "../widgets/skillFileModel.ts";

const current: SkillFolderCopyDto = { state: "current" };
const outdated: SkillFolderCopyDto = { state: "outdated" };
const other: SkillFolderCopyDto = { state: "other" };

type Places = Partial<Record<"one" | "two" | "three", SkillFolderCopyDto>>;
const skill = (copies: Places, space?: SkillFolderCopyDto, access = { project: true, space: true }): SkillFolderDto => ({
  folder: "skills/notes",
  name: "notes",
  title: "Notes",
  ...(space ? { space } : {}),
  projects: (["one", "two", "three"] as const).map((id) => ({ id, name: id, ...(copies[id] ? { copy: copies[id] } : {}) })),
  access,
});

test("only a skill's main file, or a file under a folder of skills, is worth asking about", () => {
  for (const path of ["SKILL.md", "notes/SKILL.md", ".claude/skills/notes/scripts/run.py", "skills/notes/SKILL.md"]) {
    assert.equal(mayBelongToSkill(path), true, path);
  }
  for (const path of ["README.md", "src/skills.ts", "skills", "skills/", "myskills/notes.md", "docs/SKILL.md.bak"]) {
    assert.equal(mayBelongToSkill(path), false, path);
  }
});

test("a copy for every project stands for them all; a different skill of the same name does not count", () => {
  assert.deepEqual(worksIn(skill({})), []);
  assert.deepEqual(worksIn(skill({ one: current, two: other, three: outdated })), ["one", "three"]);
  assert.deepEqual(worksIn(skill({ one: current }, current)), [EVERYWHERE]);
  assert.deepEqual(worksIn(skill({ one: current }, other)), ["one"]);
});

test("a click adds a project, takes it back, or narrows a skill that is in all of them", () => {
  assert.deepEqual(toggled(skill({}), "one"), { add: ["one"] });
  assert.deepEqual(toggled(skill({ one: current }), "one"), { remove: ["one"] });
  assert.deepEqual(toggled(skill({ one: other }), "one"), { add: ["one"] });
  assert.deepEqual(toggled(skill({ one: current }), EVERYWHERE), { space: true });
  assert.deepEqual(toggled(skill({}, current), EVERYWHERE), { space: false });
  assert.deepEqual(toggled(skill({}, current), "two"), { space: false, add: ["two"] });
});

test("the list asks first where another skill, or someone's own changes, would go", () => {
  const taken = skill({ one: other });
  assert.equal(takenPlace(taken, { add: ["one"] }), "one");
  assert.equal(takenPlace(taken, { add: ["two"] }), undefined);
  assert.equal(takenPlace(skill({}, other), { space: true }), EVERYWHERE);

  const edited = skill({ one: { state: "outdated", edited: true }, two: { state: "current", tuned: true } });
  assert.equal(changedPlace(edited, { remove: ["one"] }), "one");
  assert.equal(changedPlace(edited, { refresh: true }), "one");
  assert.equal(changedPlace(edited, { remove: ["two"] }), "two", "harness choices go with the copy they belong to");
  assert.equal(changedPlace(edited, { add: ["three"] }), undefined);
  assert.equal(changedPlace(skill({ two: { state: "current", tuned: true } }), { space: true }), undefined, "and move along to the copy that takes over");
  assert.equal(changedPlace(skill({}, { state: "current", edited: true }), { space: false, add: ["one"] }), EVERYWHERE);
});

test("installing is what puts the file's text somewhere", () => {
  assert.equal(installs({ add: ["one"] }), true);
  assert.equal(installs({ space: true }), true);
  assert.equal(installs({ refresh: true }), true);
  assert.equal(installs({ remove: ["one"] }), false);
  assert.equal(installs({ space: false }), false);
});

test("an update is offered only for a copy this person may write", () => {
  const member = { project: true, space: false };
  assert.equal(hasOlderCopy(skill({ one: outdated })), true);
  assert.equal(hasOlderCopy(skill({}, outdated)), true);
  assert.equal(hasOlderCopy(skill({}, outdated, member)), false);
  assert.equal(hasOlderCopy(skill({ one: outdated }, undefined, { project: false, space: false })), false);
  assert.equal(hasOlderCopy(skill({ one: current }, current)), false);
});

test("the list shows a change at once, as the server will answer it", () => {
  const copies = (next: SkillFolderDto) =>
    ({ space: next.space?.state, projects: Object.fromEntries(next.projects.flatMap(({ id, copy }) => copy ? [[id, copy.state]] : [])) });

  assert.deepEqual(copies(afterChange(skill({ one: current }), { add: ["two"] })), { space: undefined, projects: { one: "current", two: "current" } });
  assert.deepEqual(copies(afterChange(skill({ one: current, two: current }), { remove: ["two"] })), { space: undefined, projects: { one: "current" } });
  assert.deepEqual(copies(afterChange(skill({ one: current, two: other }), { space: true })), { space: "current", projects: { two: "other" } });
  assert.deepEqual(copies(afterChange(skill({}, current), { space: false, add: ["one"] })), { space: undefined, projects: { one: "current" } });

  const member = { project: true, space: false };
  assert.deepEqual(copies(afterChange(skill({ one: outdated }, outdated, member), { refresh: true })), { space: "outdated", projects: { one: "current" } });

  const behind: SkillFolderCopyDto = { state: "outdated", name: "jottings", edited: true, tuned: true };
  assert.deepEqual(afterChange(skill({ one: behind }), { refresh: true }).projects[0]!.copy, { state: "current", tuned: true },
    "the file's text and name take over; the harness choices stay");
});

test("the file's own project comes first, then those that have the skill", () => {
  assert.deepEqual(listedProjects(skill({ three: current }), "two"), ["two", "three", "one"]);
  assert.deepEqual(listedProjects(skill({ one: other }), "three"), ["three", "one", "two"]);
});
