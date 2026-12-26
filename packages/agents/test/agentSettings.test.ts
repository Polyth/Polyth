// What of an agent's settings is sent, what waits, and whose words win when
// the server answers while the person goes on.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("./tsxHooks.mjs", import.meta.url);
const { draftPatch, draftToInput, emptyDraft, rebaseDraft, sameDraft, SETTING_PARTS, withParts } = await import("../widgets/agentModel.ts");

const base = { ...emptyDraft("home"), name: "Watcher", charter: "Watch the prices." };

test("only the parts that say something else are sent", () => {
  assert.deepEqual(draftPatch(base, { ...base }), { patch: {}, parts: [], held: [] });
  assert.deepEqual(draftPatch(base, { ...base, notify: "off" }).patch, { notify: "off" });
  const memory = draftPatch(base, { ...base, rotateAtPercent: 80 });
  assert.deepEqual(memory.parts, ["memory"]);
  assert.equal(memory.patch.rotateAt, 0.8);
  assert.equal("prompt" in memory.patch, false);
});

test("every setting belongs to one part: what belongs to none would never be saved", () => {
  const parts = Object.values(SETTING_PARTS);
  const fields = parts.flatMap((part) => [...part.fields] as string[]);
  assert.deepEqual(fields.toSorted(), [...new Set([...Object.keys(base), "model"])].toSorted());
  const keys = parts.flatMap((part) => [...part.keys] as string[]);
  // Pausing is an action, not a setting.
  assert.deepEqual(keys.toSorted(), Object.keys(draftToInput(base, true)).filter((key) => key !== "enabled").toSorted());
});

test("a part that is not complete waits with its reason and holds back no other", () => {
  const { patch, held } = draftPatch(base, {
    ...base, name: " ", notify: "updates",
    eventTriggers: [{ id: "w", kind: "session", on: [], pace: { quietMs: 60_000, coalesce: "latest", maxPerHour: 6 } }],
  });
  assert.deepEqual(patch, { notify: "updates" });
  assert.deepEqual(held.map(({ part }) => part), ["name", "wakes"]);
  assert.ok(held.every(({ reason }) => reason.length > 3));
});

test("an agent does not move to another project while its one conversation is still in the first", () => {
  const own = { ...base, context: "session" as const, sessionId: "s1" };
  const moved = draftPatch(own, { ...own, projectId: "other", sessionId: "" });
  assert.deepEqual(moved.patch, {});
  assert.deepEqual(moved.held.map(({ part }) => part), ["route", "memory"]);
});

test("the server's answer keeps what was changed again meanwhile and takes the rest", () => {
  const sent = { ...base, notify: "off" as const };
  const now = { ...sent, name: "Price guard" };
  const answer = { ...base, notify: "off" as const, icon: "docs" as const };
  const next = rebaseDraft(answer, now, base, sent, ["notify"]);
  assert.equal(next.name, "Price guard", "still being changed here");
  assert.equal(next.icon, "docs", "changed elsewhere");
  assert.equal(next.notify, "off");
  assert.equal(rebaseDraft(answer, { ...sent, notify: "updates" }, base, sent, ["notify"]).notify, "updates", "chosen again after it was sent");
});

test("taking a change back returns its part alone", () => {
  const now = { ...base, notify: "off" as const, name: "Price guard" };
  const back = withParts(now, base, ["notify"]);
  assert.deepEqual([back.notify, back.name], [base.notify, "Price guard"]);
  assert.ok(!sameDraft(back, base));
});
