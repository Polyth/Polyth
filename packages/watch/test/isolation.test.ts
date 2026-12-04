// Foreign-Space isolation over the real canonical identity, session store and
// Space facade: a session and a project that exist, in a Space the caller is
// not in, answer exactly like an id that never existed.
import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentRuntime, Project, ProjectService, RouteRequest, SpaceContext } from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { type ServerPackageHost } from "@polyth/plugins";
import { createStore } from "@polyth/session";
import { createCanonicalSecurity } from "../../server/src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../../server/src/runtimeSecurity.ts";
import { createSessionPeople } from "../../server/src/sessionPeople.ts";
import { createSessionService } from "../../server/src/sessions.ts";
import { createSpaceGuard, createSpaceServices } from "../../server/src/spaceScope.ts";
import registerPackage from "../src/serverEntry.ts";
import { wav } from "./wav.ts";

interface Reply { status: number; body: Record<string, unknown> }

async function harness(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "polyth-watch-"));
  const security = createCanonicalSecurity({ dataDir: root, origin: "http://127.0.0.1:4400", localOnly: true, now: () => 1_000 });
  security.control.transaction(() => {
    security.control.run("INSERT INTO organizations(id,name,slug) VALUES('org_home','Home','home')");
    for (const space of ["spc_home", "spc_work"]) {
      security.control.run(
        "INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES(?,'org_home',?,?,'shared',1,1)",
        space, space, space,
      );
    }
    for (const [id, name, role, space] of [
      ["usr_ann", "Ann", "owner", "spc_home"],
      ["usr_bea", "Bea", "member", "spc_home"],
      ["usr_cara", "Cara", "member", "spc_home"],
      ["usr_dan", "Dan", "member", "spc_home"],
      ["usr_zed", "Zed", "owner", "spc_work"],
    ] as const) {
      security.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
      security.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, name);
      security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES(?,?,?,1)", space, id, role);
    }
  });
  const binding = bindCanonicalSecurity(security);
  const store = createStore(join(root, "sessions.db"));
  t.after(() => {
    void store.close();
    binding.dispose();
    security.close();
    rmSync(root, { recursive: true, force: true });
  });

  const projects: Project[] = [
    { id: "prj_home", path: join(root, "home"), name: "Home", createdAt: 1, spaceId: "spc_home" },
    { id: "prj_people", path: join(root, "people"), name: "Team", createdAt: 1, spaceId: "spc_home", people: true },
    { id: "prj_room", path: join(root, "room"), name: "Only me", createdAt: 1, spaceId: "spc_home", parentProjectId: "prj_home" },
    { id: "prj_work", path: join(root, "work"), name: "Work", createdAt: 1, spaceId: "spc_work" },
  ];
  for (const project of projects) {
    const operationId = randomUUID();
    security.resources.begin({
      operationId, resourceId: project.id, kind: "project", orgId: "org_home", spaceId: project.spaceId!,
      ownerPrincipalId: project.spaceId === "spc_home" ? "usr_ann" : "usr_zed",
      createdBy: project.spaceId === "spc_home" ? "usr_ann" : "usr_zed",
      visibility: "space",
    });
    security.resources.recordDomainReady(operationId, JSON.stringify({ id: project.id }));
    security.resources.activate(operationId, security.resources.resource(project.id)!.revision);
  }
  const serviceOf = (rows: () => Project[]): ProjectService => ({
    async list() { return rows(); },
    async add() { throw new Error("unused"); },
    async create() { throw new Error("unused"); },
    async remove() {},
    async get(id) { return rows().find((row) => row.id === id); },
  });
  const registry = {
    ...serviceOf(() => projects),
    forSpace: (ctx: { spaceId: string }) => serviceOf(() => projects.filter((row) => row.spaceId === ctx.spaceId)),
    spaceOfProject: (id: string) => projects.find((row) => row.id === id)?.spaceId,
    projectById: (id: string) => projects.find((row) => row.id === id),
    personalProject: () => undefined,
  };

  const listeners = new Set<(sessionId: string, event: unknown) => void>();
  const runtime: AgentRuntime = {
    harnessId: "opencode",
    capabilities: async () => ({
      streaming: true, permissions: true, questions: true,
      compaction: false, subagents: false, steering: false, title: "unsupported",
      attachments: { modalities: { file: "native", image: "native", url: "native" } },
    }),
    models: async () => [],
    agents: async () => [],
    ensureSession: async (input) => `backend_${input.sessionId}`,
    sessions: async () => [],
    history: async () => [],
    startTurn: async (input) => {
      for (const listener of listeners) {
        listener(input.sessionId, { type: "turn/started", turnId: `turn_${input.sessionId}` });
        listener(input.sessionId, { type: "turn/stopped", reason: "completed" });
      }
    },
    abort: async () => {},
    replyPermission: async () => {},
    replyQuestion: async () => {},
    onEvent(callback) {
      listeners.add(callback as (sessionId: string, event: unknown) => void);
      return { dispose: () => { listeners.delete(callback as (sessionId: string, event: unknown) => void); } };
    },
    dispose: async () => {},
  };
  const notified: Array<{ sessionId: string; author: string; text: string; mentions: string[] }> = [];
  const base = createSessionService({
    store,
    projects: registry,
    permissions: { evaluate: () => "ask", addRule: () => {}, rules: () => [] } as unknown as PermissionService,
    runtimes: { forSession: async () => runtime, forProject: async () => runtime },
    broadcast: { event: () => {}, projection: () => {} },
    queue: store,
    org: store,
    notify: {
      turnStopped: () => {},
      attention: () => {},
      personMessage: (input) => {
        notified.push({
          sessionId: input.sessionId,
          author: input.author.userId,
          text: input.text,
          mentions: input.mentions.map((person) => person.userId),
        });
      },
    },
  });
  const spaces = createSpaceServices({
    registry: registry as never,
    sessions: () => base,
    guard: createSpaceGuard({
      spaceOfSession: (id) => security.resources.resource(id)?.spaceId,
      spaceOfProject: (id) => registry.spaceOfProject(id),
    }),
    people: createSessionPeople(store),
  });
  const ctx = (userId: string, spaceId = "spc_home"): SpaceContext => ({
    spaceId, spaceSlug: spaceId, userId,
    role: userId === "usr_ann" || userId === "usr_zed" ? "owner" : "member",
    deployment: "local-trusted", storageDir: join(root, spaceId),
  });
  const rawHost = {
    deployment: "local-trusted",
    projects: registry,
    sessions: base,
    store,
    forSpace: (space: SpaceContext) => spaces(space),
    events: { append: (sessionId: string, type: string, data: never, opts: never) => store.append(sessionId, type, data, opts) },
    spaceStorage: (space: SpaceContext) => ({
      root: join(root, space.spaceId),
      packageDir: (id: string) => {
        const dir = join(root, space.spaceId, "packages", id);
        mkdirSync(dir, { recursive: true });
        return dir;
      },
      path: (relative: string) => join(root, space.spaceId, relative),
    }),
  } as unknown as ServerPackageHost;
  const boot = () => registerPackage(rawHost);
  let pkg = boot();

  const request = async (space: SpaceContext, method: string, path: string, body: Record<string, unknown> = {}): Promise<Reply> => {
    let status = 0;
    let payload: unknown;
    const url = new URL(`http://localhost${path}`);
    const handled = await pkg.routes!({
      method, path: url.pathname, url, space,
      req: Object.assign(Readable.from([Buffer.from(wav())]), { headers: { "content-type": "audio/wav" } }),
      requireCapability: () => {},
      body: async () => body,
      json: (code: number, value: unknown) => { status = code; payload = value; },
    } as unknown as RouteRequest);
    assert.equal(handled, true, `${method} ${path} is handled`);
    return { status, body: payload as Reply["body"] };
  };
  return { ctx, request, foreign: async () => (await spaces(ctx("usr_zed", "spc_work")).sessions.create({ projectId: "prj_work" })).id, own: async () => (await spaces(ctx("usr_ann")).sessions.create({ projectId: "prj_home" })).id, spaces };
}

test("a foreign-Space session or project answers exactly like an unknown id", async (t) => {
  const h = await harness(t);
  const foreign = await h.foreign();
  const mine = await h.own();
  const unknown = "00000000-0000-4000-8000-000000000000";
  const ann = h.ctx("usr_ann");
  const key = "isolation-key-1";
  const cases: Array<[string, (id: string) => Promise<Reply>]> = [
    ["read", (id) => h.request(ann, "GET", `/api/watch/chats/${id}`)],
    ["page", (id) => h.request(ann, "GET", `/api/watch/chats/${id}?before=5`)],
    ["send", (id) => h.request(ann, "POST", `/api/watch/chats/${id}/messages`, { text: "hi", key })],
    ["reply", (id) => h.request(ann, "POST", `/api/watch/chats/${id}/request`, { id: "perm", reply: "once" })],
    ["create", (id) => h.request(ann, "POST", "/api/watch/chats", { projectId: id.startsWith("prj") ? id : "prj_work", text: "x", key })],
  ];
  for (const [name, call] of cases) {
    const foreignId = name === "create" ? "prj_work" : foreign;
    const unknownId = name === "create" ? "prj_nope" : unknown;
    const a = await call(foreignId);
    const b = await call(unknownId);
    assert.equal(a.status, 404, `${name}: foreign is 404`);
    assert.deepEqual(a, b, `${name}: foreign and unknown answer alike`);
    assert.deepEqual(a.body, { error: "not-found" });
  }
  // The caller's own chat is reachable, so the 404s are about the Space.
  assert.equal((await h.request(ann, "GET", `/api/watch/chats/${mine}`)).status, 200);
  const overview = await h.request(ann, "GET", "/api/watch/overview");
  const ids = (overview.body.chats as Array<{ id: string }>).map((chat) => chat.id);
  assert.ok(ids.includes(mine) && !ids.includes(foreign));
  assert.ok(!(overview.body.projects as Array<{ id: string }>).some((project) => project.id === "prj_work"));
});
