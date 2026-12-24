import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { registerCoachCapabilities } from "../src/capabilities.ts";
import { buildCoachContext } from "../src/context.ts";
import { createCoachStore, type CoachProposal } from "../src/index.ts";
import type { PracticeChange } from "../src/practiceChange.ts";
import { createCoachProposalReviewStore } from "../src/proposals.ts";
import { tempDir } from "./tempDir.ts";

const projectId = "coach-1";
const ctx = { spaceId: "space-a", projectId, cwd: "/" };
const WEEKDAYS = { kind: "weekly" as const, days: [1, 2, 3, 4, 5] };

function world(t: TestContext) {
  const file = join(tempDir(join(tmpdir(), "polyth-coach-change-")), "coach.db");
  const store = createCoachStore(file);
  const review = createCoachProposalReviewStore(file);
  store.updateProfile({ onboardingState: "complete" });
  const registry = createCapabilityContributionRegistry();
  registerCoachCapabilities({ registry, space: { spaceId: "space-a" }, projectId, storeFor: async () => store });
  t.after(() => { review.close(); store.close(); });
  const run = async (name: string, input: JsonObject): Promise<CoachProposal> => {
    const tool = registry.resolve(ctx).find((item) => item.kind === "tool" && item.name === name)!;
    return JSON.parse((await registry.executor(tool.id)!(input, { sessionId: "s1", ...ctx })).output) as CoachProposal;
  };
  return {
    store, review, run,
    change: (input: JsonObject) => run("coach_propose_routine_change", input),
    told: (id: string) => review.getProposal(id)!.payload as unknown as PracticeChange,
    status: (id: string) => review.getProposal(id)!.status,
  };
}
const refused = (code: string, says?: RegExp) => (cause: Error & { code?: string }): boolean => cause.code === code && (says?.test(cause.message) ?? true);

test("a practice changes where it stands: only what was named, and only once the person agrees", async (t) => {
  const { store, review, change, told } = world(t);
  const steps = [{ title: "Warm up", minutes: 5, cue: "Shoes by the door" }, { title: "Squats", sets: 3, reps: 12 }];
  const morning = store.createRoutine({ title: "Morning exercise", cadence: WEEKDAYS, preferredMinuteOfDay: 360, minutes: 20, steps, easy: { minutes: 5, summary: "Walk" } });
  store.setRoutineOccurrence({ routineId: morning.id, dateKey: "2026-12-21", status: "done" });

  const { id, type, payload } = await change({
    routineId: morning.id, preferredMinuteOfDay: 420, minutes: 20, easy: null, reason: "You asked for a later start",
    steps: [{ title: "Warm up", minutes: 7 }, { title: "Rows", sets: 3, reps: 15 }],
  });
  assert.equal(type, "routine-change");
  // The length is the same, so it is not a change; a step under its old name keeps its cue.
  assert.deepEqual((payload as unknown as PracticeChange).change, {
    preferredMinuteOfDay: 420, steps: [{ title: "Warm up", minutes: 7, cue: "Shoes by the door" }, { title: "Rows", sets: 3, reps: 15 }], easy: null,
  });
  assert.deepEqual(store.getRoutine(morning.id), morning, "nothing moves before the answer");
  assert.deepEqual(told(id).was, { preferredMinuteOfDay: 360, steps, easy: { minutes: 5, summary: "Walk" } });

  // The person changes it meanwhile: the suggestion is told from what stands now.
  store.updateRoutine(morning.id, { title: "Morning start", preferredMinuteOfDay: 390 });
  assert.equal(told(id).title, "Morning start");
  assert.equal(told(id).was?.preferredMinuteOfDay, 390);

  assert.deepEqual({ ...review.accept(id).application, appliedAt: 0 }, { type: "routine", id: morning.id, appliedAt: 0 });
  const [now, ...others] = store.listRoutines("active");
  assert.equal(others.length, 0, "no second practice beside it");
  assert.deepEqual([now!.id, now!.title, now!.preferredMinuteOfDay, now!.minutes, now!.easy], [morning.id, "Morning start", 420, 20, undefined]);
  assert.deepEqual(now!.cadence, WEEKDAYS);
  assert.equal(now!.steps?.[1]?.title, "Rows");
  assert.equal(store.getRoutineOccurrence(morning.id, "2026-12-21")?.status, "done", "what was done stays with it");
  assert.equal(told(id).was, undefined, "an answered suggestion is not told against the present");
});

test("one practice takes the place of another, and what was suggested about the other goes with it", async (t) => {
  const { store, review, change, told, status } = world(t);
  const [neck, playlist] = [store.createRoutine({ title: "Neck and shoulders", cadence: WEEKDAYS }), store.createRoutine({ title: "To the playlist", cadence: WEEKDAYS })];
  const later = await change({ routineId: playlist.id, preferredMinuteOfDay: 480 });
  const one = await change({ routineId: neck.id, title: "Morning exercise", insteadOf: [playlist.id, neck.id, playlist.id] });
  assert.deepEqual(told(one.id), { routineId: neck.id, title: "Neck and shoulders", change: { title: "Morning exercise" }, was: { title: "Neck and shoulders" }, insteadOf: [{ id: playlist.id, title: "To the playlist" }] });
  review.accept(one.id);
  assert.deepEqual(store.listRoutines("active").map(({ id, title }) => [id, title]), [[neck.id, "Morning exercise"]]);
  assert.equal(store.getRoutine(playlist.id)?.status, "archived");
  assert.equal(status(later.id), "expired");
  assert.throws(() => review.accept(later.id), refused("conflict"));
});

test("the rhythm it had stays with the practice, whoever changes it", async (t) => {
  const { store, review, change } = world(t);
  const walk = store.createRoutine({ title: "Walk", cadence: WEEKDAYS });
  const before = () => store.getRoutine(walk.id)!.earlier?.map(({ cadence }) => cadence);
  store.updateRoutine(walk.id, { title: "Evening walk", cadence: WEEKDAYS });
  assert.equal(before(), undefined, "the same days are no change");
  store.updateRoutine(walk.id, { cadence: { kind: "daily" } });
  assert.deepEqual(before(), [WEEKDAYS]);
  review.accept((await change({ routineId: walk.id, cadence: { kind: "interval", everyDays: 3 } })).id);
  assert.deepEqual(before(), [WEEKDAYS, { kind: "daily" }]);
  assert.ok(Date.now() - store.getRoutine(walk.id)!.earlier![1]!.until < 60_000);
});

test("a practice can be ended, and another word on it takes the place of the first", async (t) => {
  const { store, review, change, status } = world(t);
  const walk = store.createRoutine({ title: "Walk", cadence: { kind: "daily" } });
  const first = await change({ routineId: walk.id, minutes: 30 });
  const second = await change({ routineId: walk.id, end: true });
  assert.equal(review.getProposal(first.id)?.replacedBy, second.id);
  assert.deepEqual(second.payload, { routineId: walk.id, title: "Walk", end: true });
  review.accept(second.id);
  assert.equal(store.getRoutine(walk.id)?.status, "archived");
  assert.equal(status(second.id), "accepted");
});

test("a suggestion nothing is left of is no longer offered once the person removes the practice", async (t) => {
  const { store, change, status } = world(t);
  const [walk, run] = [store.createRoutine({ title: "Walk", cadence: { kind: "daily" } }), store.createRoutine({ title: "Run", cadence: { kind: "daily" } })];
  const about = await change({ routineId: walk.id, minutes: 30 });
  const merge = await change({ routineId: run.id, insteadOf: [walk.id] });
  store.updateRoutine(walk.id, { status: "archived" });
  assert.deepEqual([status(about.id), status(merge.id)], ["expired", "expired"]);
});

test("a change needs a living practice and something that differs", async (t) => {
  const { store, change } = world(t);
  const walk = store.createRoutine({ title: "Walk", cadence: WEEKDAYS, preferredMinuteOfDay: 480 });
  const gone = store.createRoutine({ title: "Old", cadence: { kind: "daily" } });
  store.updateRoutine(gone.id, { status: "archived" });
  await assert.rejects(() => change({ routineId: "nobody", minutes: 5 }), refused("not-found"));
  await assert.rejects(() => change({ routineId: gone.id, minutes: 5 }), refused("conflict"));
  await assert.rejects(() => change({ routineId: walk.id, insteadOf: [gone.id] }), refused("conflict"));
  await assert.rejects(() => change({ routineId: walk.id, title: " Walk ", cadence: { kind: "weekly", days: [5, 4, 3, 2, 1] }, preferredMinuteOfDay: 480, steps: [] }), refused("invalid-input", /nothing would change/));
  await assert.rejects(() => change({ routineId: walk.id, end: true, minutes: 5 }), refused("invalid-input"));
  await assert.rejects(() => change({ routineId: walk.id, minutes: 0 }), refused("invalid-input"));
  await assert.rejects(() => change({ routineId: walk.id, preferredMinuteOfDay: 1440 }), refused("invalid-input"));
  assert.equal(store.listProposals().length, 0);
});

test("a new practice is not put beside one that is there already, unless it really is another", async (t) => {
  const { store, run } = world(t);
  const morning = store.createRoutine({ title: "Ранкова руханка", cadence: WEEKDAYS, preferredMinuteOfDay: 360, minutes: 20 });
  const propose = (input: JsonObject) => run("coach_propose_routine", { title: "Дихання", cadence: { kind: "daily" }, ...input });
  await assert.rejects(() => propose({ title: " ранкова руханка ", preferredMinuteOfDay: 1200 }), refused("conflict", new RegExp(morning.id)));
  await assert.rejects(() => propose({ preferredMinuteOfDay: 370 }), refused("conflict", /coach_propose_routine_change/));
  await assert.rejects(() => propose({ preferredMinuteOfDay: 350, minutes: 15 }), refused("conflict"));
  assert.equal(store.listProposals().length, 0);
  // Right after it, on its free days, without a time of its own, or knowingly.
  const beside: JsonObject[] = [{ preferredMinuteOfDay: 380 }, { preferredMinuteOfDay: 360, cadence: { kind: "weekly", days: [6, 0] } }, {}, { preferredMinuteOfDay: 360, another: true }];
  for (const input of beside) {
    assert.equal((await propose(input)).type, "routine");
  }
});

test("the coach is shown every practice, also those of other days", (t) => {
  const { store } = world(t);
  const now = Date.parse("2030-01-02T10:00:00Z"); // a Wednesday
  const today = store.createRoutine({ title: "Every day", cadence: { kind: "daily" } });
  const other = store.createRoutine({ title: "On Mondays", cadence: { kind: "weekly", days: [1] }, minutes: 10, steps: [{ title: "Stretch", minutes: 10 }] });
  const read = (maxChars?: number) => JSON.parse(buildCoachContext(store, { now, ...(maxChars ? { maxChars } : {}) })) as { today: { routines: { id: string }[] }; otherPractices: { id: string; steps?: unknown }[] };
  const whole = read();
  assert.deepEqual(whole.today.routines.map(({ id }) => id), [today.id]);
  assert.deepEqual(whole.otherPractices.map(({ id, steps }) => [id, steps]), [[other.id, [{ title: "Stretch", minutes: 10 }]]]);
  for (let i = 0; i < 4; i += 1) store.recordReflection({ text: "x".repeat(900) });
  assert.deepEqual(read(4_000).otherPractices.map(({ id, steps }) => [id, steps]), [[other.id, undefined]], "short, but never left out");
});
