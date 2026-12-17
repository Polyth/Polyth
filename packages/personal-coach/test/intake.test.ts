import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SessionProjection, SpaceContext } from "@polyth/contracts";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { personalCoachIntakeRoutes } from "../src/intakeRoutes.ts";
import { personalCoachSessionRoute } from "../src/sessionRoute.ts";
import { COACH_PLAN_PROMPT } from "../src/intake.ts";
import { COACH_PROJECT, scoped } from "./projectHarness.ts";

const space: SpaceContext = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: "/tmp/space-a" };
const fresh = () => createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-intake-")), "coach.db"));

function setup() {
  const store = fresh();
  const rows: SessionProjection[] = [];
  const sent: Array<{ id: string; text: string; displayText?: string }> = [];
  const contexts: string[] = [];
  const coach = {
    coachProject: async (_c: SpaceContext, projectId: unknown) => {
      if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return { id: COACH_PROJECT };
    },
    forProject: async (_c: SpaceContext, projectId: unknown): Promise<CoachStore> => {
      if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return store;
    },
  };
  const host = {
    pluginId: "personal-coach",
    events: { append: async (id: string) => { contexts.push(id); } },
    forSpace: () => ({
      sessions: {
        list: async () => rows,
        create: async (input: { title?: string }) => {
          const id = `s${rows.length + 1}`;
          rows.push({ id, projectId: COACH_PROJECT, spaceId: "space-a", createdAt: 1, updatedAt: 1, status: "idle", title: input.title ?? "Coach" } as SessionProjection);
          return { id };
        },
        send: async (id: string, input: { text: string; displayText?: string }) => { sent.push({ id, ...input }); return { turnId: "t" }; },
      },
    }),
  };
  const session = personalCoachSessionRoute(host as never, { coach: coach as never, ensureCapabilities: async () => {} });
  const intake = personalCoachIntakeRoutes(coach);
  return { store, rows, sent, contexts, session, intake };
}

async function call(route: RouteHandler, target: string, method: string, input: Record<string, unknown> = {}, projectId: string | null = COACH_PROJECT) {
  let status = 0;
  let value: unknown;
  const { url, body } = scoped(target, method, input, projectId);
  const handled = await route({
    req: {} as never, res: {} as never, path: url.pathname, method, url,
    ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
    space, requireCapability: () => {}, body: async () => body,
    json: (code, payload) => { status = code; value = payload; },
  });
  return { handled, status, value: value as Record<string, any> };
}

test("GET is null before the first save; PUT merges and validates", async () => {
  const h = setup();
  assert.deepEqual((await call(h.intake, "/api/personal-coach/intake", "GET")).value, { intake: null });
  const first = await call(h.intake, "/api/personal-coach/intake", "PUT", { intake: { goal: "  Run 5 km  ", days: [3, 1, 1], minutesPerDay: 20 } });
  assert.equal(first.value.intake.goal, "Run 5 km");
  assert.deepEqual(first.value.intake.days, [1, 3]);
  const second = await call(h.intake, "/api/personal-coach/intake", "PUT", { intake: { style: "direct", obstacles: ["time", "pain"], stage: 3, completedAt: 5 } });
  assert.equal(second.value.intake.goal, "Run 5 km");
  assert.equal(second.value.intake.style, "direct");
  assert.equal(second.value.intake.completedAt, undefined, "completedAt is server-owned");
  assert.equal(second.value.intake.stage, 3);
  assert.equal((await call(h.intake, "/api/personal-coach/intake", "GET")).value.intake.minutesPerDay, 20);
  const cleared = await call(h.intake, "/api/personal-coach/intake", "PUT", { intake: { motivation: null, goal: null } });
  assert.equal(cleared.value.intake.goal, undefined);
  h.store.close();
});

test("PUT refuses bad enums and over-long text and stores nothing", async () => {
  const h = setup();
  const bad = [
    { style: "harsh" }, { minutesPerDay: 15 }, { obstacles: ["lazy"] }, { preferredTimes: ["night"] },
    { days: [7] }, { days: [1.5] }, { goal: "x".repeat(501) }, { obstacleNote: "x".repeat(301) }, { stage: 6 },
  ];
  for (const intake of bad) {
    await assert.rejects(() => call(h.intake, "/api/personal-coach/intake", "PUT", { intake }), (e: { code?: string }) => e.code === "invalid-input");
  }
  assert.equal(h.store.getIntake(), null);
  await assert.rejects(() => call(h.intake, "/api/personal-coach/intake", "PUT", { intake: { goal: "x" } }, "other-project"), (e: { code?: string }) => e.code === "not-found");
  h.store.close();
});

test("POST /intake/plan: 409 without a goal; with one it starts onboarding and sends the plan prompt once", async () => {
  const h = setup();
  const refused = await call(h.session, "/api/personal-coach/intake/plan", "POST", { timeZone: "Europe/Kyiv" });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.value, { error: "intake-incomplete" });
  assert.equal(h.sent.length, 0);

  await call(h.intake, "/api/personal-coach/intake", "PUT", { intake: { goal: "Run 5 km", style: "direct" } });
  const first = await call(h.session, "/api/personal-coach/intake/plan", "POST", { timeZone: "Europe/Kyiv", displayText: "Build my plan" });
  assert.equal(first.status, 200);
  assert.equal(first.value.sessionId, "s1");
  assert.equal(h.store.profile().onboardingState, "started");
  assert.equal(h.store.profile().tone, "direct");
  assert.equal(h.store.profile().timeZone, "Europe/Kyiv");
  assert.equal(typeof h.store.getIntake()?.completedAt, "number");
  assert.deepEqual(h.sent, [{ id: "s1", text: COACH_PLAN_PROMPT, displayText: "Build my plan" }]);
  assert.deepEqual(h.contexts, ["s1"]);
  assert.equal(h.store.canonicalSessionId(), "s1");

  // Still running: a repeat returns the same session and sends nothing.
  h.rows[0]!.status = "working";
  const again = await call(h.session, "/api/personal-coach/intake/plan", "POST", { timeZone: "Europe/Kyiv" });
  assert.equal(again.value.sessionId, "s1");
  assert.equal(h.sent.length, 1);
  assert.equal(h.rows.length, 1);
  h.store.close();
});
