import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Project, SpaceContext, SpaceStorage, ToolExecutionContext } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import { failure } from "../src/policy.ts";
import { serverStore } from "../src/servers.ts";
import { createMonitoringService } from "../src/service.ts";
import { REMOTE_METRICS_COMMAND } from "../src/collect.ts";

const fixtures = resolve(import.meta.dirname, "../../../.scratch/monitoring/tests");
mkdirSync(fixtures, { recursive: true });
const directory = (t: test.TestContext) => {
  const root = mkdtempSync(join(fixtures, "servers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const storage = (root: string): SpaceStorage => ({ root,
  packageDir(id) { const dir = join(root, "packages", id); mkdirSync(dir, { recursive: true }); return dir; },
  path: (rel) => join(root, rel),
});
const METRICS = "Linux\nweb-1\n4\n0.50 0.40 0.30 1/200 99\n8000000\n4000000\n1234.5\n";

/** Space `one` (projects a, b), Space `two` (x); SSH connections `mine` (usable by owner), `theirs` (nobody here), `gone` (no longer usable for server work). */
function fixture(t: test.TestContext) {
  const root = directory(t);
  const space = (spaceId: string, role = "owner"): SpaceContext =>
    ({ spaceId, spaceSlug: spaceId, userId: "owner", role, deployment: "local-trusted", storageDir: join(root, spaceId) }) as SpaceContext;
  const one = space("one");
  const projects = [
    { id: "a", spaceId: "one", name: "DevOps", path: root },
    { id: "b", spaceId: "one", name: "Website", path: root },
    { id: "x", spaceId: "two", name: "Foreign", path: root },
  ] as unknown as Project[];
  const execs: Array<{ id: string; command: string }> = [];
  const connections = new Map([["mine", { id: "mine", name: "wf" }], ["theirs", { id: "theirs", name: "secret" }], ["gone", { id: "gone", name: "old" }]]);
  const ssh = {
    get: (id: string) => connections.get(id),
    usable: (id: string, principal: { kind: string; userId?: string }) =>
      id === "mine" || (id === "gone" && principal.kind === "person"),
    exec: async (id: string, command: string) => { execs.push({ id, command }); return { code: 0, stdout: command === REMOTE_METRICS_COMMAND ? METRICS : "" }; },
  };
  const host = {
    pluginId: "monitoring", deployment: "local-trusted",
    services: { get: (key: { id: string }) => key.id === "polyth.service.ssh" ? ssh : undefined },
    projects: { list: async () => projects },
    spaceStorage: (ctx: SpaceContext) => storage(ctx.storageDir),
    systemSpaceContext: (id: string) => id === "one" ? one : (() => { throw failure("not-found", "Space not found"); })(),
    forSpace: (ctx: SpaceContext) => ({
      projects: { get: async (id: string) => projects.find((p) => p.id === id && p.spaceId === ctx.spaceId), list: async () => projects.filter((p) => p.spaceId === ctx.spaceId) },
      sessions: { snapshot: async (id: string) => ({ spaceId: "one", projectId: id === "in-b" ? "b" : "a" }) },
    }),
  } as unknown as ServerPackageHost;
  const service = createMonitoringService(host);
  service.enable();
  return { root, one, space, service, execs };
}

test("a project watches its own SSH servers; other projects and Spaces do not see them", async (t) => {
  const { one, space, service, execs } = fixture(t);
  const added = await service.addServer(one, "a", { connectionId: "mine", name: "  wf\u0007 " }, { instanceOwner: false });
  assert.match(added.id, /^srv-[0-9a-f]{16}$/);
  assert.equal(added.name, "wf", "control characters and padding are dropped");

  const hosts = await service.hosts(one, { projectId: "a" });
  assert.deepEqual(hosts.map((item) => [item.projectId, item.kind, item.server ?? false, item.homeProjectId ?? null]),
    [["a", "local", false, null], [added.id, "ssh", true, "a"]]);
  assert.deepEqual((await service.hosts(one, { projectId: "b" })).map((item) => item.projectId), ["b"], "another project lists only its own host");
  assert.deepEqual((await service.hosts(one)).map((item) => item.projectId), ["a", "b", added.id], "without a project: every machine of the Space");

  const snapshot = await service.snapshot(one, added.id);
  assert.equal(snapshot.metrics.hostname, "web-1");
  assert.deepEqual(execs.map((item) => item.id), ["mine"], "the probe ran on the server's own connection");

  const foreign = space("two");
  await assert.rejects(service.snapshot(foreign, added.id), { code: "not-found" }, "another Space never reads this Space's server");
  await assert.rejects(service.addServer(foreign, "a", { connectionId: "mine", name: "x" }, { instanceOwner: false }), { code: "not-found" });
});

test("only a Space administrator adds a connection they may use, once per project", async (t) => {
  const { one, space, service } = fixture(t);
  await assert.rejects(service.addServer(space("one", "member"), "a", { connectionId: "mine", name: "wf" }, { instanceOwner: false }), { code: "forbidden" });
  await assert.rejects(service.addServer(one, "a", { connectionId: "theirs", name: "x" }, { instanceOwner: false }), { code: "not-found" },
    "a connection the person may not use reads as missing");
  await assert.rejects(service.addServer(one, "a", { connectionId: "nope", name: "x" }, { instanceOwner: false }), { code: "not-found" });
  await assert.rejects(service.addServer(one, "a", { connectionId: "mine", name: "  " }, { instanceOwner: false }), { code: "invalid-input" });
  const first = await service.addServer(one, "a", { connectionId: "mine" }, { instanceOwner: false });
  assert.equal(first.name, "wf", "the connection's name is the default");
  await assert.rejects(service.addServer(one, "a", { connectionId: "mine", name: "again" }, { instanceOwner: false }), { code: "conflict" });
  await service.addServer(one, "b", { connectionId: "mine", name: "same host, other project" }, { instanceOwner: false });

  await assert.rejects(service.removeServer(space("one", "member"), first.id), { code: "forbidden" });
  await service.removeServer(one, first.id);
  await assert.rejects(service.snapshot(one, first.id), { code: "not-found" });
  assert.deepEqual((await service.project(one, "a")).servers, []);
});

test("a server whose connection is no longer usable for server work is not probed", async (t) => {
  const { one, service, execs } = fixture(t);
  const server = await service.addServer(one, "a", { connectionId: "gone", name: "old" }, { instanceOwner: false });
  await assert.rejects(service.snapshot(one, server.id), { code: "unavailable" });
  assert.equal(execs.length, 0);
});

test("hiding Monitoring in a project is kept per project and only an administrator changes it", async (t) => {
  const { one, space, service } = fixture(t);
  assert.equal((await service.project(one, "a")).hidden, false, "shown by default");
  assert.equal((await service.setHidden(one, "a", true)).hidden, true);
  assert.equal((await service.project(one, "b")).hidden, false);
  await assert.rejects(service.setHidden(space("one", "member"), "a", false), { code: "forbidden" });
  await assert.rejects(service.setHidden(one, "a", "no"), { code: "invalid-input" });
  await assert.rejects(service.project(space("two"), "a"), { code: "not-found" });
  assert.equal((await service.setHidden(one, "a", false)).hidden, false);
});

test("agents in the watching project read its servers under the server's own grants; other projects do not", async (t) => {
  const { root, one, service } = fixture(t);
  const server = await service.addServer(one, "a", { connectionId: "mine", name: "wf" }, { instanceOwner: false });
  const inA: ToolExecutionContext = { spaceId: "one", sessionId: "s", projectId: "a", cwd: root };
  const inB: ToolExecutionContext = { ...inA, sessionId: "in-b", projectId: "b" };
  await assert.rejects(service.agentRead({ action: "metrics", machine: server.id }, inA), { code: "forbidden" }, "no metrics grant yet");
  await service.putPolicy(one, server.id, { agentAccess: { metrics: true, services: false, logs: false }, serviceUnits: [], logPaths: [], memoryWarningPercent: 85, loadWarningRatio: 1 }, 0);
  const read = await service.agentRead({ action: "metrics", machine: server.id }, inA) as { metrics: { hostname: string } };
  assert.equal(read.metrics.hostname, "web-1");
  const listed = await service.agentRead({ action: "machines" }, inA) as { machines: Array<{ machine: string; server?: boolean }> };
  assert.deepEqual(listed.machines.map((item) => [item.machine, item.server ?? false]), [["a", false], [server.id, true]]);
  await assert.rejects(service.agentRead({ action: "metrics", machine: server.id }, inB), { code: "forbidden" }, "another project's agent is not the Monitoring agent");
});

test("a damaged server list is refused, never trusted", (t) => {
  const root = directory(t);
  const store = serverStore(storage(root));
  writeFileSync(join(root, "packages/monitoring/servers.json"), "{\"v\":1,\"servers\":[{\"id\":\"../x\",\"connectionId\":\"c\",\"projectId\":\"a\",\"name\":\"n\",\"addedBy\":\"u\",\"addedAt\":1}],\"hidden\":[]}");
  assert.deepEqual(store.list(), [], "a row with a bad id is dropped");
  writeFileSync(join(root, "packages/monitoring/servers.json"), "not json");
  assert.throws(() => store.list(), { code: "unavailable" });
});
