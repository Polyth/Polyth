import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRuntime, HarnessContext, HarnessProvider, SessionProjection, SpaceContext } from "@polyth/contracts";
import { bindPackageServices, createServerServiceRegistry, serverServiceKey, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";
import { createHarnessPool, createHarnessRegistry } from "../src/index.ts";
import { harnessRoutes } from "../src/serverEntry.ts";

type RouteRequest = Parameters<NonNullable<ServerPackage["routes"]>>[0];

const context = { spaceId: "s", projectId: "p", cwd: "/tmp" };
const session = (over: Partial<SessionProjection> = {}): SessionProjection =>
    ({ id: "session", projectId: "p", title: "t", createdAt: 0, updatedAt: 0, status: "idle", ...over }) as SessionProjection;

const setup = () => {
    const order: string[] = [];
    const launches: HarnessContext[] = [];
    const registry = createHarnessRegistry();
    const provider: HarnessProvider = {
        descriptor: { id: "claude", name: "Claude", priority: 0, integration: "test" },
        probe: async () => ({ harnessId: "claude", installed: true, authenticated: true, healthy: true }),
        createRuntime: async (launch: HarnessContext) => {
            order.push("create");
            launches.push(launch);
            return { dispose: async () => {} } as AgentRuntime;
        },
    };
    registry.register(provider);
    registry.configureNativeResume(async (projection, harnessId) => {
        order.push(projection.backendSessionId ? `restore:${harnessId}:${projection.backendSessionId}` : `check:${harnessId}`);
        return projection.backendSessionId === "native-unchecked"
            ? { verified: false, nativeSessionId: projection.backendSessionId }
            : { verified: true };
    });
    const pool = createHarnessPool({
        registry,
        legacyHarnessId: "claude",
        context: async (projectId, cwd, sessionId) => ({ ...context, projectId, cwd: cwd!, ...(sessionId ? { sessionId } : {}) }),
    });
    return { registry, pool, order, launches };
};

test("an existing native session is restored and checked before its runtime is created, and only then", async () => {
    const { pool, order, launches } = setup();
    const resumed = session({ resolvedHarnessId: "claude", backendSessionId: "native-1" });
    await pool.forSession(resumed, "/tmp");
    assert.deepEqual(order, ["restore:claude:native-1", "create"]);
    assert.deepEqual(launches[0]?.nativeContinuity, { verified: true }, "the runtime learns it may promise continuity");
    assert.equal(pool.hasSessionRuntime("session"), true);
    await pool.forSession(resumed, "/tmp");
    assert.deepEqual(order, ["restore:claude:native-1", "create"], "a live runtime is reused without another restore");
    await pool.retireSession("session");
    assert.equal(pool.hasSessionRuntime("session"), false);
    await pool.dispose();
});

test("a new conversation is only checked, a session that fails the check is named, and a failing hook never blocks a resume", async () => {
    const { registry, pool, order, launches } = setup();
    await pool.forSession(session({ id: "fresh" }), "/tmp");
    assert.deepEqual(order, ["check:claude", "create"]);
    assert.deepEqual(launches[0]?.nativeContinuity, { verified: true });
    await pool.forSession(session({ id: "unchecked", resolvedHarnessId: "claude", backendSessionId: "native-unchecked" }), "/tmp");
    assert.deepEqual(launches[1]?.nativeContinuity, { verified: false, nativeSessionId: "native-unchecked" });
    registry.configureNativeResume(async () => { throw new Error("disk gone"); });
    await pool.forSession(session({ id: "other", resolvedHarnessId: "claude", backendSessionId: "native-2" }), "/tmp");
    assert.equal(order.at(-1), "create");
    assert.deepEqual(launches[2]?.nativeContinuity, { verified: false, nativeSessionId: "native-2" });
    registry.configureNativeResume(undefined);
    await pool.forSession(session({ id: "off", resolvedHarnessId: "claude", backendSessionId: "native-3" }), "/tmp");
    assert.equal(launches[3]?.nativeContinuity, undefined, "without recording nothing is promised");
    await pool.dispose();
});

test("the sweep-now route sweeps only the caller's Space and only for a harness manager", async () => {
    const swept: Array<readonly string[] | undefined> = [];
    const registry = createHarnessRegistry();
    const services = createServerServiceRegistry();
    services.provide(serverServiceKey("harnesses"), registry);
    const host = {
        pluginId: "harness-runtime",
        services: bindPackageServices(services, "harness-runtime"),
        spaceStorage: () => ({ root: "/nonexistent", packageDir: () => "/nonexistent", path: () => "/nonexistent" }),
        forSpace: () => ({ projects: { list: async () => [], get: async () => undefined }, sessions: {} }),
    } as unknown as ServerPackageHost;
    const report = { spaces: 1, removed: 2, freedBytes: 300, keptBytes: 0, skipped: {} };
    const route = harnessRoutes(host, undefined, { nativeHistory: { sweep: async (spaceIds) => { swept.push(spaceIds); return report; } } });
    const invoke = async (principal: unknown) => {
        let status = 0;
        let body: unknown;
        const url = new URL("/api/harnesses/native-history/sweep", "http://localhost");
        const request = {
            path: url.pathname, method: "POST", url, principal,
            space: { spaceId: "space-a", spaceSlug: "space-a", userId: "user-a", role: "owner", storageDir: "/nonexistent" } as SpaceContext,
            body: async () => ({}),
            json(nextStatus: number, nextBody: unknown) { status = nextStatus; body = nextBody; },
        } as RouteRequest;
        await route(request);
        return { status, body };
    };
    assert.deepEqual(await invoke({ kind: "local-user" }), { status: 200, body: report });
    assert.deepEqual(swept, [["space-a"]]);
    await assert.rejects(invoke({ kind: "user", userId: "member" }), { code: "forbidden" });
    assert.equal(swept.length, 1);
});
