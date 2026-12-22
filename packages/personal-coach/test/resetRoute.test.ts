import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SessionProjection, SpaceContext } from "@polyth/contracts";
import { createCoachConversations } from "../src/conversations.ts";
import { configureMoments } from "../src/moments.ts";
import { personalCoachResetRoute } from "../src/resetRoute.ts";
import { createPersonalCoachService } from "../src/service.ts";
import { sendToCoachThread, threadKey } from "../src/thread.ts";
import { fakePeople } from "./fakePeople.ts";
import { COACH_PROJECT, coachRow, fakeProjects } from "./projectHarness.ts";

const space = (root: string): SpaceContext => ({
  spaceId: "space-a",
  spaceSlug: "space-a",
  userId: "user",
  role: "owner",
  deployment: "local-trusted",
  storageDir: root,
});

async function invoke(route: RouteHandler, ctx: SpaceContext, projectId = COACH_PROJECT): Promise<{ status: number; value: unknown }> {
  let status = 0;
  let value: unknown;
  const handled = await route({
    req: {} as never,
    res: {} as never,
    path: "/api/personal-coach/reset",
    method: "POST",
    url: new URL("http://local/api/personal-coach/reset"),
    ingress: { kind: "internal", serviceId: "test" },
    principal: { kind: "internal-service", serviceId: "test" },
    space: ctx,
    requireCapability: () => {},
    body: async () => ({ projectId }),
    json: (code, response) => { status = code; value = response; },
  });
  assert.equal(handled, true);
  return { status, value };
}

const setup = (root: string) => {
  const ctx = space(root);
  const one = coachRow(COACH_PROJECT, ctx.spaceId, "Morning");
  const two = coachRow("coach-2", ctx.spaceId, "Evening");
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({ user: [one, two] }),
    people: () => fakePeople(root),
  });
  return { ctx, coach };
};

test("reset clears this project's Coach moments and state, and no other project's", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reset-route-"));
  const { ctx, coach } = setup(root);
  const store = await coach.forProject(ctx, COACH_PROJECT);
  store.updateProfile({
    timeZone: "Europe/Kyiv",
    tone: "direct",
    onboardingState: "complete",
  });
  store.createGoal({ title: "Private goal" });
  const sibling = await coach.forProject(ctx, "coach-2");
  sibling.createGoal({ title: "Sibling goal" });
  const settings = {
    timeZone: "Europe/Kyiv",
    dailyCheckIn: { enabled: true, minuteOfDay: 510 },
    weeklyReview: { enabled: true, day: 0, minuteOfDay: 1080 },
    eveningWrapUp: { enabled: true, minuteOfDay: 1260 },
  };
  configureMoments(store, settings);
  configureMoments(sibling, settings);

  const route = personalCoachResetRoute({ coach });
  const response = await invoke(route, ctx);

  assert.equal(response.status, 200);
  assert.equal(store.listGoals().length, 0);
  assert.equal(store.profile().onboardingState, "new");
  assert.equal(store.profile().tone, "direct");
  assert.equal(store.profile().timeZone, "Europe/Kyiv");
  assert.deepEqual(store.moments(), [], "the moments are off again after a reset");
  assert.equal(sibling.moments().length, 3, "another Coach project keeps its moments");
  assert.equal(sibling.listGoals().length, 1, "another Coach project is untouched");
  coach.close();
});

test("after a reset the next words start a new conversation, and the old chat stays in the list", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reset-route-"));
  const { ctx, coach } = setup(root);
  const rows: SessionProjection[] = [];
  const sent: string[] = [];
  const sessions = {
    list: async () => rows,
    create: async ({ title }: { title: string }) => {
      const id = `chat-${rows.length + 1}`;
      rows.push({ id, title, projectId: COACH_PROJECT, spaceId: ctx.spaceId, status: "idle", createdAt: 1, updatedAt: rows.length } as SessionProjection);
      return { id };
    },
    send: async (id: string) => { sent.push(id); return {}; },
    events: async () => [],
  } as never;
  const say = async (text: string) => sendToCoachThread(await coach.forProject(ctx, COACH_PROJECT), sessions, { space: ctx, projectId: COACH_PROJECT, text, seen: new Map() });
  const listed = async () => (await createCoachConversations({ store: (space, id) => coach.forProject(space, id), sessions: () => sessions })(ctx, COACH_PROJECT)).conversations.map(({ sessionId }) => sessionId);
  await say("Привіт");
  await say("Як справи?");
  const other = await coach.forProject(ctx, "coach-2");
  other.kvSet(threadKey(ctx.userId), "other-chat");
  assert.deepEqual([sent, await listed()], [["chat-1", "chat-1"], []], "the conversation itself is not among the earlier chats");

  await invoke(personalCoachResetRoute({ coach }), ctx);
  assert.equal((await coach.forProject(ctx, COACH_PROJECT)).kvGet(threadKey(ctx.userId)), undefined);
  assert.deepEqual([await listed(), rows[0]!.status], [["chat-1"], "idle"], "kept, and now an earlier one");
  await say("Почнімо знову");
  assert.deepEqual([sent.at(-1), await listed()], ["chat-2", ["chat-1"]]);
  assert.equal(other.kvGet(threadKey(ctx.userId)), "other-chat", "another coach keeps its own");
  coach.close();
});

test("reset needs no Schedule", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reset-route-"));
  const { ctx, coach } = setup(root);
  (await coach.forProject(ctx, COACH_PROJECT)).createGoal({ title: "Goal" });
  const route = personalCoachResetRoute({ coach });

  await invoke(route, ctx);
  assert.equal((await coach.forProject(ctx, COACH_PROJECT)).listGoals().length, 0);
  coach.close();
});

test("reset refuses a project that is not the caller's Coach project", async () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-reset-route-"));
  const { ctx, coach } = setup(root);
  const route = personalCoachResetRoute({ coach });
  await assert.rejects(() => invoke(route, ctx, "someone-elses"), (cause: Error & { code?: string }) => cause.code === "not-found");
  coach.close();
});
