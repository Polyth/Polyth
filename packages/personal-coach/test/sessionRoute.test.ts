import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SessionService, SpaceContext } from "@polyth/contracts";
import { COACH_PROJECT, coachRow } from "./projectHarness.ts";
import { createCoachStore } from "../src/index.ts";
import type { PersonalCoachService } from "../src/service.ts";
import { personalCoachSessionRoute } from "../src/sessionRoute.ts";

const ctx: SpaceContext = {
  spaceId: "space-a",
  spaceSlug: "space-a",
  userId: "user",
  role: "owner",
  deployment: "local-trusted",
  storageDir: "/tmp/space-a",
};

async function invoke(route: RouteHandler, input: Record<string, unknown> = {}, projectId: string | null = COACH_PROJECT) {
  let status = 0;
  let value: unknown;
  const handled = await route({
    req: {} as never,
    res: {} as never,
    path: "/api/personal-coach/session",
    method: "POST",
    url: new URL("http://local/api/personal-coach/session"),
    ingress: { kind: "internal", serviceId: "test" },
    principal: { kind: "internal-service", serviceId: "test" },
    space: ctx,
    requireCapability: () => {},
    body: async () => (projectId === null ? input : { ...input, projectId }),
    json: (code, body) => { status = code; value = body; },
  });
  return { handled, status, value };
}

const unused = () => { throw new Error("unused by session route tests"); };

const fakeCoach = (store: ReturnType<typeof createCoachStore>) => ({
  coachProject: async (_space: SpaceContext, projectId: unknown) => {
    if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
    return coachRow(COACH_PROJECT, ctx.spaceId);
  },
  forProject: async (_space: SpaceContext, projectId: unknown) => {
    if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
    return store;
  },
  reviewForProject: unused,
  resetForProject: unused,
  close: () => {},
}) as unknown as PersonalCoachService;

const host = (sessions: SessionService, append: (sessionId: string, type: string, data: Record<string, unknown>, opts?: { ignorable?: boolean; producerPlugin?: string }) => void) => ({
  pluginId: "personal-coach",
  forSpace: () => ({ projects: {} as never, sessions }),
  events: {
    async append(sessionId: string, type: string, data: Record<string, unknown>, opts?: { ignorable?: boolean; producerPlugin?: string }) {
      append(sessionId, type, data, opts);
      return {} as never;
    },
  },
}) as never;

test("Coach session is created in the Coach project, prepares its capabilities and injects bounded package context", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-session-"));
  const coachStore = createCoachStore(join(root, "coach.db"));
  coachStore.createGoal({ title: "Ship Coach", priority: 3 });
  let createdProjectId = "";
  let preparedProjectId = "";
  let appended: {
    sessionId: string;
    type: string;
    data: Record<string, unknown>;
    opts?: { ignorable?: boolean; producerPlugin?: string };
  } | undefined;

  const sessions = {
    async create(input: { projectId: string; title?: string }) {
      createdProjectId = input.projectId;
      assert.equal(preparedProjectId, input.projectId, "capabilities must be registered before session materialization");
      assert.equal(input.title, "Coach");
      return { id: "coach-session" };
    },
  } as unknown as SessionService;

  const route = personalCoachSessionRoute(
    host(sessions, (sessionId, type, data, opts) => { appended = { sessionId, type, data, opts }; }),
    {
      coach: fakeCoach(coachStore),
      ensureCapabilities: (space, projectId) => {
        assert.equal(space.spaceId, ctx.spaceId);
        preparedProjectId = projectId;
      },
    },
  );

  const response = await invoke(route);
  assert.equal(response.handled, true);
  assert.equal(response.status, 200);
  assert.deepEqual(response.value, { sessionId: "coach-session" });
  assert.equal(createdProjectId, COACH_PROJECT);
  assert.equal(appended?.sessionId, "coach-session");
  assert.equal(appended?.type, "package/context");
  assert.equal(appended?.data.packageId, "personal-coach");
  assert.notEqual(appended?.opts?.ignorable, true, "package/context must survive deriveMessages filtering");
  assert.equal(appended?.opts?.producerPlugin, "personal-coach");
  const snapshot = JSON.parse(String(appended?.data.text)) as { activeGoals: Array<{ title: string }> };
  assert.equal(snapshot.activeGoals[0]?.title, "Ship Coach");
  coachStore.close();
});

test("Coach session refuses a project that is not the caller's Coach project and creates nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-session-"));
  const store = createCoachStore(join(root, "coach.db"));
  let created = false;
  const sessions = { async create() { created = true; return { id: "never" }; } } as unknown as SessionService;
  const route = personalCoachSessionRoute(host(sessions, () => {}), { coach: fakeCoach(store), ensureCapabilities: () => {} });
  for (const projectId of [null, "foreign"]) {
    await assert.rejects(
      () => invoke(route, {}, projectId),
      (cause: Error & { code?: string }) => cause.code === "not-found" && cause.message === "Coach project not found",
    );
  }
  assert.equal(created, false);
  store.close();
});

test("Coach session title is bounded before session creation", async () => {
  let created = false;
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-session-"));
  const store = createCoachStore(join(root, "coach.db"));
  const sessions = {
    async create() { created = true; return { id: "never" }; },
  } as unknown as SessionService;
  const route = personalCoachSessionRoute(host(sessions, () => {}), { coach: fakeCoach(store), ensureCapabilities: () => {} });

  await assert.rejects(
    () => invoke(route, { title: "x".repeat(121) }),
    (cause: Error & { code?: string }) => cause.code === "invalid-input",
  );
  assert.equal(created, false);
  store.close();
});
