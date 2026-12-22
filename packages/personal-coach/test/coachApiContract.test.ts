import { test } from "node:test";
import assert from "node:assert/strict";
import { createCoachApi } from "../widgets/api.ts";
import { createCoachJourneyApi } from "../widgets/journeyApi.ts";
import { createCoachTransport, type CoachTransport } from "../widgets/scopedTransport.ts";

function rig(reply: unknown) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const make = (method: string) => async (path: string, body?: unknown) => { calls.push({ method, path, body }); return reply; };
  const base = { get: make("GET"), post: make("POST"), put: make("PUT"), patch: make("PATCH"), delete: make("DELETE") } as unknown as CoachTransport;
  const transport = createCoachTransport("p1", base);
  const api = createCoachJourneyApi(createCoachApi("p1", transport), "p1", transport);
  return { calls, api };
}

test("plan start, measure log/list, mood and easy completion use the Contract routes", async () => {
  const r = rig({ entries: [], profile: {}, accepted: [], skipped: [], reminders: {} });
  await r.api.startPlan(["a", "b"]);
  await r.api.logMeasure("g 1", 72.5, "morning");
  await r.api.measureEntries("g1", 500);
  await r.api.recordMood(2);
  await r.api.completeCommitment("c1", { variant: "easy" });
  await r.api.completeCommitment("c2");
  await r.api.updateGoal("g1", { measure: null });
  assert.deepEqual(r.calls.map((c) => `${c.method} ${c.path}`), [
    "POST /api/personal-coach/plan/start",
    "POST /api/personal-coach/goals/g%201/measure",
    "GET /api/personal-coach/goals/g1/measure?limit=60&projectId=p1",
    "POST /api/personal-coach/checkins",
    "POST /api/personal-coach/commitments/c1/complete",
    "POST /api/personal-coach/commitments/c2/complete",
    "PATCH /api/personal-coach/goals/g1",
  ]);
  assert.deepEqual(r.calls[0]!.body, { proposalIds: ["a", "b"], projectId: "p1" });
  assert.deepEqual(r.calls[1]!.body, { value: 72.5, note: "morning", projectId: "p1" });
  assert.deepEqual(r.calls[3]!.body, { mood: 2, projectId: "p1" });
  assert.deepEqual(r.calls[4]!.body, { variant: "easy", projectId: "p1" });
  assert.deepEqual(r.calls[5]!.body, { projectId: "p1" });
  assert.deepEqual(r.calls[6]!.body, { measure: null, projectId: "p1" });
});
