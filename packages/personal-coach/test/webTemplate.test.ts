import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { PageDefinition, ProjectTemplateDefinition } from "@polyth/web-sdk";
import type { CoachJourneyApi } from "../widgets/journeyApi.ts";
import { createCoachTransport } from "../widgets/scopedTransport.ts";
import { registerCoachTemplate } from "../widgets/templateRegistration.ts";
import type { CoachHomeDto } from "../widgets/api.ts";
import { COACH_HOME_PAGE_ID, COACH_TEMPLATE_ID } from "../src/template.ts";
import { coachLocales } from "../src/i18n/index.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, { window: dom, document: dom.document, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event });
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const { createElement: h } = await import("react");
const { createCoachScope } = await import("../widgets/coachScope.ts");
const { renderToStaticMarkup } = await import("react-dom/server");
const { CoachProjectGate, ActiveCoachGate } = await import("../widgets/ProjectGate.tsx");

test("the Coach template and its home page are registered together and removed together", () => {
  const events: string[] = [];
  let template: ProjectTemplateDefinition | undefined;
  let page: PageDefinition | undefined;
  const host = {
    pages: { register: (definition: PageDefinition) => { page = definition; events.push("page+"); return () => { events.push("page-"); }; } },
    projectTemplates: { register: (definition: ProjectTemplateDefinition) => { template = definition; events.push("template+"); return () => { events.push("template-"); }; } },
  };
  const off = registerCoachTemplate(host, () => null);
  assert.equal(template?.id, COACH_TEMPLATE_ID);
  assert.equal(page?.id, COACH_HOME_PAGE_ID);
  assert.equal(template?.homePageId, page?.id);
  assert.equal(template?.label(), "Coach");
  assert.equal(template?.defaultName?.(), "Coach");
  assert.equal(template?.description(), "A private space with your coach: goals, today's tasks, reminders.");
  assert.equal(template?.identityTitle?.(), "Name your coach project");
  assert.equal(template?.identityNote?.(), "Private to you.");
  assert.equal(template?.icon, "target");
  assert.deepEqual(template?.composition, { directions: ["wellbeing"], packageOverrides: { "personal-coach": "include" } });
  for (const dispose of off) dispose();
  assert.deepEqual(events.toSorted(), ["page+", "page-", "template+", "template-"]);
});

test("a host without templates or pages registers nothing and does not throw", () => {
  assert.deepEqual(registerCoachTemplate({}, () => null), []);
});

test("every locale carries the new template and outside-project strings", () => {
  for (const [locale, messages] of Object.entries(coachLocales)) {
    for (const key of ["coach.template.description", "coach.template.identityTitle", "coach.template.identityNote", "coach.outsideProject"] as const) {
      assert.ok(messages?.[key], `${locale} lacks ${key}`);
    }
  }
});

test("every Coach call carries the project id: query on GET/DELETE, body otherwise, never overridable", async () => {
  const seen: Array<[string, string, unknown]> = [];
  const record = (method: string) => async (path: string, body?: unknown) => { seen.push([method, path, body]); return {} as never; };
  const transport = createCoachTransport("coach-1", {
    get: async (path) => { seen.push(["GET", path, undefined]); return {} as never; },
    delete: async (path) => { seen.push(["DELETE", path, undefined]); return {} as never; },
    post: record("POST"), put: record("PUT"), patch: record("PATCH"),
  });
  await transport.get("/api/personal-coach/home");
  await transport.get("/api/personal-coach/goals?status=active");
  await transport.delete("/api/personal-coach/goals/primary");
  await transport.post("/api/personal-coach/goals", { title: "x", projectId: "someone-elses" });
  await transport.put("/api/personal-coach/settings", { tone: "direct" });
  await transport.patch("/api/personal-coach/goals/g1");
  assert.deepEqual(seen, [
    ["GET", "/api/personal-coach/home?projectId=coach-1", undefined],
    ["GET", "/api/personal-coach/goals?status=active&projectId=coach-1", undefined],
    ["DELETE", "/api/personal-coach/goals/primary?projectId=coach-1", undefined],
    ["POST", "/api/personal-coach/goals", { title: "x", projectId: "coach-1" }],
    ["PUT", "/api/personal-coach/settings", { tone: "direct", projectId: "coach-1" }],
    ["PATCH", "/api/personal-coach/goals/g1", { projectId: "coach-1" }],
  ]);
});

const homeFor = (title: string): CoachHomeDto => ({
  revision: 1, date: "2026-09-10",
  profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: "complete", updatedAt: 1 },
  today: { actions: [], total: 0, routines: [] },
  attention: { overdue: [], overdueTotal: 0, overloaded: false },
  upcoming: { items: [], total: 0 },
  activeGoals: [{ id: title, title, status: "active", priority: 1 }], activeGoalTotal: 1,
  suggestionCount: 0, reviewDue: false,
});

test("switching Coach projects never shows the other's data: a late answer lands in its own project's client", async () => {
  const pending = new Map<string, (home: CoachHomeDto) => void>();
  const scope = createCoachScope({
    makeApi: (projectId) => ({ home: () => new Promise<CoachHomeDto>((resolve) => pending.set(projectId, resolve)) }) as unknown as CoachJourneyApi,
    openSession: async () => {},
    friendlyError: (_action, cause) => String(cause),
    isCoachProject: (id) => id === "coach-1" || id === "coach-2",
  });
  const first = scope.entry("coach-1");
  const second = scope.entry("coach-2");
  assert.notEqual(first.client, second.client);
  assert.equal(scope.entry("coach-1"), first, "one entry per project");
  const loadFirst = first.client.refresh();
  const loadSecond = second.client.refresh();
  pending.get("coach-2")!(homeFor("Second"));
  await loadSecond;
  // The answer for the project the person left arrives after the switch.
  pending.get("coach-1")!(homeFor("First"));
  await loadFirst;
  assert.equal(second.client.getSnapshot().home?.activeGoals[0]?.title, "Second");
  assert.equal(first.client.getSnapshot().home?.activeGoals[0]?.title, "First");
  scope.dispose();
});

test("a disposed scope drops answers that arrive afterwards", async () => {
  let resolve!: (home: CoachHomeDto) => void;
  const scope = createCoachScope({
    makeApi: () => ({ home: () => new Promise<CoachHomeDto>((r) => { resolve = r; }) }) as unknown as CoachJourneyApi,
    openSession: async () => {},
    friendlyError: () => "",
    isCoachProject: () => true,
  });
  const { client } = scope.entry("coach-1");
  const load = client.refresh();
  scope.dispose();
  resolve(homeFor("Late"));
  await load;
  assert.equal(client.getSnapshot().home, undefined);
});

test("outside a Coach project the widgets show one quiet line instead of data", () => {
  const scope = createCoachScope({
    makeApi: () => ({}) as unknown as CoachJourneyApi,
    openSession: async () => {},
    friendlyError: () => "",
    isCoachProject: (id) => id === "coach-1",
  });
  const render = (projectId: string | null) => renderToStaticMarkup(
    h(CoachProjectGate, { scope, projectId, children: () => h("p", null, "DATA") }),
  );
  assert.match(render("plain-project"), /Open a coach project to see this\./);
  assert.match(render(null), /Open a coach project to see this\./);
  assert.doesNotMatch(render("plain-project"), /DATA/);
  assert.match(render("coach-1"), /DATA/);
  // Timeline cards stay silent outside a Coach project.
  const store = { subscribe: () => () => {}, getSnapshot: () => ({ activeProjectId: "plain-project" }) };
  assert.equal(renderToStaticMarkup(h(ActiveCoachGate, { scope, store, quiet: true, children: () => h("p", null, "CARD") })), "");
  scope.dispose();
});
