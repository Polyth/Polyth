import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SessionProjection, SessionService, SpaceContext } from "@polyth/contracts";
import { COACH_PROJECT, coachRow } from "./projectHarness.ts";
import { createCoachStore } from "../src/index.ts";
import type { PersonalCoachService } from "../src/service.ts";
import { personalCoachSessionRoute } from "../src/sessionRoute.ts";
import { createCoachSessionFlow } from "../src/sessionFlow.ts";
import { COACH_STATE_MAX_CHARS, buildCoachStateBlock, sendToCoachThread } from "../src/thread.ts";
import { BEHAVIOR } from "../src/capabilities.ts";

const ctx: SpaceContext = {
  spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner",
  deployment: "local-trusted", storageDir: "/tmp/space-a",
};

function rig() {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-thread-"));
  const store = createCoachStore(join(root, "coach.db"));
  const rows: SessionProjection[] = [];
  const sent: Array<{ id: string; text: string; displayText?: string; attachments?: unknown[] }> = [];
  const sessions = {
    list: async () => rows,
    create: async (input: { projectId: string; title?: string }) => {
      const id = `t${rows.length + 1}`;
      rows.push({ id, projectId: input.projectId, spaceId: ctx.spaceId, createdAt: 1, updatedAt: 1, status: "idle", title: input.title ?? "" } as SessionProjection);
      return { id };
    },
    send: async (id: string, input: { text: string; displayText?: string }) => { sent.push({ id, ...input }); return { turnId: "x" }; },
  } as unknown as SessionService;
  const coach = {
    coachProject: async (_s: SpaceContext, projectId: unknown) => {
      if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return coachRow(COACH_PROJECT, ctx.spaceId);
    },
    forProject: async (_s: SpaceContext, projectId: unknown) => {
      if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return store;
    },
    close: () => {},
  } as unknown as PersonalCoachService;
  const host = {
    pluginId: "personal-coach",
    forSpace: () => ({ projects: {} as never, sessions }),
    events: { append: async () => ({}) as never },
  } as never;
  const route: RouteHandler = personalCoachSessionRoute(host, { coach, ensureCapabilities: () => {} });
  const call = async (method: string, path: string, body: Record<string, unknown> = {}, projectId: string = COACH_PROJECT) => {
    let value: unknown;
    const url = new URL(`http://local${path}${method === "GET" ? `?projectId=${projectId}` : ""}`);
    await route({
      req: {} as never, res: {} as never, path, method, url,
      ingress: { kind: "internal", serviceId: "test" },
      principal: { kind: "internal-service", serviceId: "test" },
      space: ctx, requireCapability: () => {},
      body: async () => ({ ...body, projectId }),
      json: (_c, v) => { value = v; },
    });
    return value as Record<string, unknown>;
  };
  return { store, rows, sent, sessions, call };
}

test("thread: create on first send, resume afterwards, GET reports the id", async () => {
  const r = rig();
  assert.deepEqual(await r.call("GET", "/api/personal-coach/thread"), { sessionId: null });
  const first = await r.call("POST", "/api/personal-coach/session", { thread: true, text: "hi", clientId: "c1" });
  assert.equal(first.sessionId, "t1");
  const second = await r.call("POST", "/api/personal-coach/session", { thread: true, text: "again", clientId: "c2" });
  assert.equal(second.sessionId, "t1");
  assert.equal(r.rows.length, 1);
  assert.equal(r.store.kvGet("thread:user"), "t1");
  assert.deepEqual(await r.call("GET", "/api/personal-coach/thread"), { sessionId: "t1" });
  assert.equal(r.sent.length, 2);
  r.store.close();
});

test("thread: a repeated clientId is sent once", async () => {
  const r = rig();
  await r.call("POST", "/api/personal-coach/session", { thread: true, text: "hi", clientId: "same" });
  await r.call("POST", "/api/personal-coach/session", { thread: true, text: "hi", clientId: "same" });
  assert.equal(r.sent.length, 1);
  r.store.close();
});

test("thread: a deleted or archived thread is replaced and the old one stays", async () => {
  const r = rig();
  await r.call("POST", "/api/personal-coach/session", { thread: true, text: "one", clientId: "a" });
  r.rows[0]!.status = "archived";
  const next = await r.call("POST", "/api/personal-coach/session", { thread: true, text: "two", clientId: "b" });
  assert.equal(next.sessionId, "t2");
  assert.equal(r.store.kvGet("thread:user"), "t2");
  r.rows.splice(1, 1); // the second one is deleted
  assert.deepEqual(await r.call("GET", "/api/personal-coach/thread"), { sessionId: null });
  const third = await r.call("POST", "/api/personal-coach/session", { thread: true, text: "three", clientId: "c" });
  assert.equal(third.sessionId, "t2");
  assert.equal(r.rows.find((row) => row.id === "t1")?.status, "archived");
  r.store.close();
});

test("thread: person's words are displayText, the hidden text carries a bounded coach-state", async () => {
  const r = rig();
  r.store.createGoal({ title: "Run 5 km", priority: 3 });
  await r.call("POST", "/api/personal-coach/session", { thread: true, text: "How am I doing?", clientId: "x" });
  const message = r.sent[0]!;
  assert.equal(message.displayText, "How am I doing?");
  assert.match(message.text, /^<coach-state as-of="\d{4}-\d\d-\d\dT[^"]+Z">\{.*\}<\/coach-state>\n\nHow am I doing\?$/s);
  assert.ok(message.text.includes("Run 5 km"));
  const block = buildCoachStateBlock(r.store, Date.now());
  assert.ok(block.length <= COACH_STATE_MAX_CHARS);
  r.store.createGoal({ title: "x".repeat(110), priority: 2 });
  assert.ok(buildCoachStateBlock(r.store, Date.now()).length <= COACH_STATE_MAX_CHARS);
  r.store.close();
});

test("thread: files go to the coach with or without words, and only uploads", async () => {
  const { store, sent, sessions } = rig();
  const flow = createCoachSessionFlow({ store: async () => store, sessions: () => sessions, prepare: () => undefined, context: async () => undefined });
  const file = { id: "f1", name: "analysis.pdf", mime: "application/pdf", size: 10, kind: "file", path: "_inbox/f1-analysis.pdf" };
  await flow(ctx, COACH_PROJECT, { thread: true, clientId: "c1", attachments: [file] });
  assert.equal(sent.length, 1, "a file alone is a message");
  assert.deepEqual(sent[0]!.attachments, [file]);
  assert.equal(sent[0]!.displayText, "");
  assert.match(sent[0]!.text, /<coach-state /, "health limits still ride along");
  for (const path of ["src/secret.txt", "/etc/passwd", undefined]) {
    await assert.rejects(flow(ctx, COACH_PROJECT, { thread: true, text: "х", attachments: [{ ...file, path }] }), /uploads/);
  }
  assert.equal(sent.length, 1);
});

test("thread: a foreign project is not-found and creates nothing", async () => {
  const r = rig();
  await assert.rejects(r.call("POST", "/api/personal-coach/session", { thread: true, text: "x" }, "foreign"),
    (cause: Error & { code?: string }) => cause.code === "not-found");
  await assert.rejects(r.call("GET", "/api/personal-coach/thread", {}, "foreign"),
    (cause: Error & { code?: string }) => cause.code === "not-found");
  assert.equal(r.rows.length, 0);
  r.store.close();
});

test("thread: sendToCoachThread helper works without a route and the day mode still works", async () => {
  const r = rig();
  const sessions = { list: async () => r.rows, create: async (i: { projectId: string }) => { r.rows.push({ id: "h1", projectId: i.projectId, spaceId: ctx.spaceId, createdAt: 1, updatedAt: 1, status: "idle", title: "Coach" } as SessionProjection); return { id: "h1" }; }, send: async (id: string, i: { text: string; displayText?: string }) => { r.sent.push({ id, ...i }); return {}; } };
  const out = await sendToCoachThread(r.store, sessions as never, { space: ctx, projectId: COACH_PROJECT, text: "discuss week" });
  assert.equal(out.sessionId, "h1");
  assert.equal(r.sent[0]!.displayText, "discuss week");
  const day = await r.call("POST", "/api/personal-coach/session", { day: true, text: "day msg", clientId: "d" });
  assert.ok(day.dayKey);
  assert.notEqual(day.sessionId, "h1");
  r.store.close();
});

test("the behaviour says only the latest coach-state block is current", () => {
  assert.ok(BEHAVIOR.includes("Only the latest coach-state block is current"));
});
