// The people room is no workspace: no harness probes, discovers or launches
// there, and a catalog read naming it answers as for no project.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentRuntime, HarnessContext, HarnessProvider, SessionProjection, SpaceContext, SpaceStorage } from "@polyth/contracts";
import { bindPackageServices, createServerServiceRegistry, serverServiceKey, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";
import { createHarnessPool, createHarnessRegistry } from "../src/index.ts";
import { harnessRoutes } from "../src/serverEntry.ts";

type RouteRequest = Parameters<NonNullable<ServerPackage["routes"]>>[0];

const recording = () => {
    const calls: string[] = [];
    const provider: HarnessProvider = {
        descriptor: { id: "claude", name: "Claude", priority: 0, integration: "test" },
        probe: async (context) => {
            calls.push(`probe ${context.projectId}`);
            return { harnessId: "claude", installed: true, authenticated: true, healthy: true };
        },
        discover: async (context) => { calls.push(`discover ${context.projectId}`); return { catalog: { models: [] } }; },
        createRuntime: async (context) => {
            calls.push(`runtime ${context.projectId}`);
            return { dispose: async () => {} } as AgentRuntime;
        },
    };
    const registry = createHarnessRegistry({ refusesProject: (projectId) => projectId === "room" });
    registry.register(provider);
    return { registry, calls };
};

const contextOf = (projectId: string): HarnessContext => ({ spaceId: "s", projectId, cwd: `/work/${projectId}` });
const session = (projectId: string, over: Partial<SessionProjection> = {}): SessionProjection =>
    ({ id: `session-${projectId}`, projectId, title: "t", createdAt: 0, updatedAt: 0, status: "idle", ...over }) as SessionProjection;

const poolOf = (registry: ReturnType<typeof createHarnessRegistry>, prepared: string[]) => createHarnessPool({
    registry,
    legacyHarnessId: "claude",
    context: async (projectId, cwd, sessionId) => ({ ...contextOf(projectId), cwd: cwd ?? `/work/${projectId}`, ...(sessionId ? { sessionId } : {}) }),
    beforeCreate: async (_provider, context) => { prepared.push(context.projectId); },
});

test("no catalog read or runtime acquisition reaches a harness for the people room", async () => {
    const { registry, calls } = recording();
    const prepared: string[] = [];
    const pool = poolOf(registry, prepared);
    const refusals = [
        () => registry.probe(contextOf("room")),
        () => registry.roster(contextOf("room")),
        () => registry.snapshots(contextOf("room"), { detail: true, force: true }),
        () => registry.resolve(contextOf("room"), { mode: "auto" }),
        () => pool.harnessSnapshots("room", undefined, { detail: true }),
        () => pool.forProject("room"),
        () => pool.forProject("room", "/work/room", "claude"),
        () => pool.forSession(session("room"), "/work/room"),
        // A persisted route skips resolution and goes straight to the factory.
        () => pool.forSession(session("room", { resolvedHarnessId: "claude", backendSessionId: "native" }), "/work/room"),
    ];
    for (const refused of refusals) await assert.rejects(refused, { code: "not-found" });
    assert.deepEqual({ calls, prepared }, { calls: [], prepared: [] });

    await pool.harnessSnapshots("project", undefined, { detail: true });
    await pool.forProject("project");
    await pool.forSession(session("project"), "/work/project");
    assert.deepEqual(prepared, ["project", "project"]);
    assert.ok(calls.includes("probe project") && calls.includes("discover project"));
    assert.equal(calls.filter((call) => call === "runtime project").length, 2);
    await pool.dispose();
});

test("harness catalog routes answer for the people room as for no project; other routes refuse it", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "polyth-harness-people-room-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const space = { spaceId: "s", spaceSlug: "s", userId: "u", role: "owner", storageDir: root } as SpaceContext;
    const storage: SpaceStorage = { root, packageDir: (packageId) => join(root, "packages", packageId), path: (relative) => join(root, relative) };
    const { registry, calls } = recording();
    const services = createServerServiceRegistry();
    services.provide(serverServiceKey("harnesses"), registry);
    const rows = new Map([
        ["room", { id: "room", path: "/work/room", spaceId: "s", people: true }],
        ["project", { id: "project", path: "/work/project", spaceId: "s" }],
    ]);
    const host = {
        pluginId: "harness-runtime",
        services: bindPackageServices(services, "harness-runtime"),
        spaceStorage: () => storage,
        forSpace: () => ({ projects: { list: async () => [], get: async (id: string) => rows.get(id) }, sessions: {} }),
    } as unknown as ServerPackageHost;
    const route = harnessRoutes(host);
    const invoke = async (path: string, method = "GET") => {
        let status = 0;
        const url = new URL(path, "http://localhost");
        await route({
            path: url.pathname, method, url, space, principal: { kind: "local-user" },
            body: async () => ({}),
            json(code: number) { status = code; },
        } as unknown as RouteRequest);
        return status;
    };

    for (const path of ["/api/harnesses/roster", "/api/harnesses/snapshots?detail=1&", "/api/harnesses?"]) {
        assert.equal(await invoke(`${path}${path.includes("?") ? "" : "?"}projectId=room`), 200);
    }
    assert.ok(calls.length > 0);
    assert.deepEqual(calls.filter((call) => call.endsWith(" room")), []);

    const before = calls.length;
    for (const [path, method] of [
        ["/api/harnesses/claude/refresh-models?projectId=room", "POST"],
        ["/api/harnesses/claude/controls?projectId=room", "GET"],
    ] as const) await assert.rejects(invoke(path, method), { code: "not-found" }, path);
    assert.equal(calls.length, before);

    assert.equal(await invoke("/api/harnesses/snapshots?detail=1&projectId=project"), 200);
    assert.ok(calls.includes("discover project"));
});
