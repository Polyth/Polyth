import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext, SpaceRole } from "@polyth/contracts";
import { COACH_ABOUT_TOPICS } from "../src/index.ts";
import { personalCoachAboutRoutes } from "../src/aboutRoutes.ts";
import { createPersonalCoachService } from "../src/service.ts";
import { fakePeople } from "./fakePeople.ts";
import { coachRow, fakeProjects, notFoundShape, ordinaryRow, scoped } from "./projectHarness.ts";

const person = (root: string, userId: string, spaceId = "space-a", role: SpaceRole = "member"): SpaceContext => ({
  spaceId, spaceSlug: spaceId, userId, role, deployment: "local-trusted", storageDir: root,
});

function harness() {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-about-routes-"));
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({
      alice: [coachRow("coach-a1", "space-a"), ordinaryRow("plain", "space-a")],
      bob: [coachRow("coach-b1", "space-a")],
    }),
    people: () => fakePeople(root),
  });
  const route: RouteHandler = personalCoachAboutRoutes(coach);
  const call = async (space: SpaceContext, target: string, method: string, input: Record<string, unknown> = {}, projectId: string | null = "coach-a1") => {
    let status = 0;
    let value: unknown;
    const { url, body } = scoped(target, method, input, projectId);
    const handled = await route({
      req: {} as never, res: {} as never, path: url.pathname, method, url,
      ingress: { kind: "internal", serviceId: "test" },
      principal: { kind: "internal-service", serviceId: "test" },
      space, requireCapability: () => {},
      body: async () => body,
      json: (code, payload) => { status = code; value = payload; },
    });
    return { handled, status, value: value as any };
  };
  return { root, coach, route, call };
}

test("GET /about returns every topic in fixed order and no open ask initially", async () => {
  const h = harness();
  const res = await h.call(person(h.root, "alice"), "/api/personal-coach/about", "GET");
  assert.equal(res.handled, true);
  assert.equal(res.status, 200);
  assert.deepEqual(res.value.topics.map((view: any) => view.topic), [...COACH_ABOUT_TOPICS]);
  assert.ok(res.value.topics.every((view: any) => view.state === "open" && Array.isArray(view.facts) && view.facts.length === 0));
  assert.equal(res.value.ask, null);
  h.coach.close();
});

test("POST/PATCH/DELETE /about: CRUD, duplicate words, clear nulls, undo id and 409", async () => {
  const h = harness();
  const alice = person(h.root, "alice");
  const created = await h.call(alice, "/api/personal-coach/about", "POST", {
    topic: "conditions", text: "  Болить\tправе коліно ", avoid: " без стрибків ", since: " з весни ",
  });
  assert.equal(created.status, 201);
  assert.equal(created.value.text, "Болить праве коліно");
  assert.equal(created.value.avoid, "без стрибків");
  assert.equal(created.value.since, "з весни");
  assert.equal(created.value.source, "person");
  const id = created.value.id as string;

  const duplicate = await h.call(alice, "/api/personal-coach/about", "POST", {
    topic: "conditions", text: "болить ПРАВЕ  коліно", avoid: "можна плавати", source: "start",
  });
  assert.equal(duplicate.status, 201);
  assert.equal(duplicate.value.id, id);
  assert.equal(duplicate.value.avoid, "можна плавати");
  assert.equal(duplicate.value.source, "start");

  await assert.rejects(
    () => h.call(alice, "/api/personal-coach/about", "POST", { id, topic: "sleep", text: "Інший факт" }),
    (error: { code?: string }) => error.code === "conflict",
  );

  const patched = await h.call(alice, `/api/personal-coach/about/${id}`, "PATCH", { avoid: null, since: null, text: "Коліно в нормі" });
  assert.equal(patched.status, 200);
  assert.equal(patched.value.text, "Коліно в нормі");
  assert.equal(patched.value.avoid, undefined);
  assert.equal(patched.value.since, undefined);

  const deleted = await h.call(alice, `/api/personal-coach/about/${id}`, "DELETE");
  assert.equal(deleted.status, 204);
  const after = await h.call(alice, "/api/personal-coach/about", "GET");
  assert.equal(after.value.topics.find((view: any) => view.topic === "conditions").facts.length, 0);

  // Undo: the same id brings the forgotten fact back.
  const restored = await h.call(alice, "/api/personal-coach/about", "POST", {
    id, topic: "conditions", text: "Коліно в нормі", state: "past",
  });
  assert.equal(restored.status, 201);
  assert.equal(restored.value.id, id);
  assert.equal(restored.value.state, "past");
  h.coach.close();
});

test("topic states and asks: PUT topic view, never closes the ask, POST asks/:id", async () => {
  const h = harness();
  const alice = person(h.root, "alice");
  const store = await h.coach.forProject(alice, "coach-a1");
  store.rememberAbout({ topic: "conditions", text: "Астма" });
  const nothing = await h.call(alice, "/api/personal-coach/about/topics/conditions", "PUT", { state: "nothing" });
  assert.equal(nothing.status, 200);
  assert.equal(nothing.value.topic, "conditions");
  assert.equal(nothing.value.state, "nothing");
  assert.equal(nothing.value.facts.length, 1, "nothing keeps the facts");
  const open = await h.call(alice, "/api/personal-coach/about/topics/conditions", "PUT", { state: "open" });
  assert.equal(open.value.state, "known");

  const ask = store.ask({ topic: "sleep", question: "Коли лягаєте?", answers: ["о 22", "пізніше"] });
  let view = await h.call(alice, "/api/personal-coach/about", "GET");
  assert.equal(view.value.ask.id, ask.id);
  assert.equal(view.value.topics.find((item: any) => item.topic === "sleep").askedAt, ask.createdAt);
  const closed = await h.call(alice, `/api/personal-coach/about/asks/${ask.id}`, "POST", { state: "answered" });
  assert.equal(closed.status, 200);
  assert.equal(closed.value.state, "answered");
  assert.ok(closed.value.closedAt);
  view = await h.call(alice, "/api/personal-coach/about", "GET");
  assert.equal(view.value.ask, null);

  const second = store.ask({ topic: "food", question: "Що їсте вранці?" });
  const never = await h.call(alice, "/api/personal-coach/about/topics/food", "PUT", { state: "never" });
  assert.equal(never.value.state, "never");
  assert.equal(store.openAsk(), undefined);
  assert.equal(store.listAsks().find((item) => item.id === second.id)?.state, "never");
  h.coach.close();
});

test("bad input is 400 invalid-input; unknown ids and projects are 404 not-found", async () => {
  const h = harness();
  const alice = person(h.root, "alice");
  const badPosts = [
    { topic: "unknown", text: "x" },
    { topic: "conditions" },
    { topic: "conditions", text: "x".repeat(301) },
    { topic: "conditions", text: "x", avoid: "x".repeat(201) },
    { topic: "conditions", text: "x", since: "x".repeat(61) },
    { topic: "conditions", text: "x", state: "later" },
    { topic: "conditions", text: "x", source: "talk" },
  ];
  for (const body of badPosts) {
    await assert.rejects(
      () => h.call(alice, "/api/personal-coach/about", "POST", body),
      (error: { code?: string }) => error.code === "invalid-input",
    );
  }
  const store = await h.coach.forProject(alice, "coach-a1");
  const fact = store.rememberAbout({ topic: "conditions", text: "Астма" });
  const ask = store.ask({ topic: "sleep", question: "Коли лягаєте?" });
  await assert.rejects(() => h.call(alice, "/api/personal-coach/about", "PATCH", {}, "plain"), (error: { code?: string }) => error.code === "not-found");
  for (const [target, method, body] of [
    [`/api/personal-coach/about/${fact.id}`, "PATCH", { text: "" }],
    ["/api/personal-coach/about/topics/conditions", "PUT", { state: "known" }],
    ["/api/personal-coach/about/topics/nope", "PUT", { state: "never" }],
    [`/api/personal-coach/about/asks/${ask.id}`, "POST", { state: "open" }],
  ] as const) {
    await assert.rejects(
      () => h.call(alice, target, method, body as Record<string, unknown>),
      (error: { code?: string }) => error.code === "invalid-input",
    );
  }
  for (const [target, method] of [
    ["/api/personal-coach/about/missing", "PATCH"],
    ["/api/personal-coach/about/missing", "DELETE"],
    ["/api/personal-coach/about/asks/missing", "POST"],
  ] as const) {
    await assert.rejects(
      () => h.call(alice, target, method, method === "POST" ? { state: "answered" } : {}),
      (error: { code?: string }) => error.code === "not-found",
    );
  }
  h.coach.close();
});

test("another person's project and an unknown project are the same 404 and change nothing", async () => {
  const h = harness();
  const alice = person(h.root, "alice");
  const bob = person(h.root, "bob");
  const store = await h.coach.forProject(alice, "coach-a1");
  const fact = store.rememberAbout({ topic: "conditions", text: "Приватне" });
  const shapes: unknown[] = [];
  const attempts: Array<() => Promise<unknown>> = [
    () => h.call(bob, "/api/personal-coach/about", "GET", {}, "coach-a1"),
    () => h.call(bob, `/api/personal-coach/about/${fact.id}`, "PATCH", { text: "Чуже" }, "coach-a1"),
    () => h.call(bob, `/api/personal-coach/about/${fact.id}`, "DELETE", {}, "coach-a1"),
    () => h.call(bob, "/api/personal-coach/about", "POST", { topic: "sleep", text: "Чуже" }, "coach-a1"),
    () => h.call(alice, "/api/personal-coach/about", "GET", {}, "plain"),
    () => h.call(alice, "/api/personal-coach/about", "GET", {}, "no-such-project"),
  ];
  for (const attempt of attempts) {
    await assert.rejects(attempt, (cause) => { shapes.push(notFoundShape(cause)); return true; });
  }
  for (const shape of shapes) assert.deepEqual(shape, { code: "not-found", message: "Coach project not found" });
  assert.equal(store.getAbout(fact.id)?.text, "Приватне");
  const bobViews = await h.call(bob, "/api/personal-coach/about", "GET", {}, "coach-b1");
  assert.equal(bobViews.value.topics.every((view: any) => view.facts.length === 0), true);
  h.coach.close();
});
