import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentCapabilityContribution, JsonObject, SpaceContext, ToolExecutionContext } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import { SERVER_BEHAVIOR_SECTIONS, serverServiceKey } from "@polyth/plugins";
import { PAGE_APPS_RULE, PAGE_APPS_TOOL_NAME, createPageAppsTool } from "../src/agentTool.ts";
import { createPageAppsService } from "../src/service.ts";
import registerPackage from "../src/serverEntry.ts";

const space = (spaceId: string, userId: string) =>
  ({ spaceId, userId, role: "member", spaceSlug: spaceId, storageDir: "" }) as unknown as SpaceContext;

const MEMBERS = new Set(["space/alice", "space/bob"]);

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "page-apps-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  mkdirSync(join(project, "_out"), { recursive: true });
  let id = 0;
  const service = createPageAppsService({
    path: (ctx, relative) => join(root, "people", ctx.userId!, ctx.spaceId, relative),
    newId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
  });
  // chat-1 and chat-2 are Alice's own; "team" is read by others too.
  const privacy = new Map<string, { privateTo?: string }>([["chat-1", { privateTo: "alice" }], ["chat-2", { privateTo: "alice" }], ["team", {}]]);
  const tool = createPageAppsTool({
    service,
    personSpace: (userId, spaceId) => (MEMBERS.has(`${spaceId}/${userId}`) ? space(spaceId, userId) : undefined),
    sessionPrivacy: (_spaceId, sessionId) => privacy.get(sessionId),
  });
  const call = (input: JsonObject, extra: Partial<ToolExecutionContext> = {}) =>
    tool.execute!(input, { sessionId: "chat-1", projectId: "proj", cwd: project, spaceId: "space", actorUserId: "alice", ...extra });
  const write = (file: string, html: string) => writeFileSync(join(project, file), html);
  /** The person's one app; fails unless there is exactly one. */
  const onlyApp = async (userId = "alice") => {
    const { apps } = await service.list(space("space", userId));
    assert.equal(apps.length, 1);
    const [app] = apps;
    assert.ok(app);
    return app;
  };
  return { tool, call, write, project, root, service, onlyApp };
}

test("the tool is named, approval-free and steers app requests away from packages", (t) => {
  const { tool } = fixture(t);
  const descriptor = tool.descriptor as { kind: string; name: string; mutating: boolean; description: string };
  assert.equal(descriptor.kind, "tool");
  assert.equal(descriptor.name, PAGE_APPS_TOOL_NAME);
  assert.equal(descriptor.mutating, false);
  assert.match(descriptor.description, /not a Polyth package/);
  assert.match(descriptor.description, /window\.polyth\.storage/);
  assert.match(PAGE_APPS_RULE, /polyth_apps/);
  assert.match(PAGE_APPS_RULE, /package only when/);
});

test("save keeps a project page as the person's app, and saving the same file again makes its next version", async (t) => {
  const { call, write, onlyApp } = fixture(t);
  write("_out/tracker.html", "<p>v1</p>");
  const created = await call({ action: "save", title: "Tracker", file: "_out/tracker.html" });
  assert.match(created.output, /Saved the app “Tracker”/);

  write("_out/tracker.html", "<p>v2</p>");
  assert.match((await call({ action: "save", title: "Tracker", file: "./_out/tracker.html" })).output, /version 2/);
  assert.match((await call({ action: "save", title: "Tracker", file: "_out/tracker.html" })).output, /already has this page/);

  const app = await onlyApp();
  assert.deepEqual(app.source, { sessionId: "chat-1", projectId: "proj", from: "_out/tracker.html" });
  const listed = await call({ action: "list" });
  assert.match(listed.output, /“Tracker” · version 2/);
  const got = await call({ action: "get", id: app.id });
  assert.match(got.output, /<p>v2<\/p>/);
});

test("save with html updates the same app from the same chat; save with id replaces and renames any of the person's apps", async (t) => {
  const { call, onlyApp } = fixture(t);
  await call({ action: "save", title: "Counter", html: "<b>1</b>" });
  await call({ action: "save", title: "counter", html: "<b>2</b>" });
  const counter = await onlyApp();
  assert.equal(counter.version, 2);

  // Another chat names the app by id rather than making a second one.
  const replaced = await call({ action: "save", id: counter.id, title: "Counter Pro", html: "<b>3</b>" }, { sessionId: "chat-2" });
  assert.match(replaced.output, /Updated “Counter Pro”.*version 3/);
  const renamed = await onlyApp();
  assert.equal(renamed.title, "Counter Pro");
  assert.deepEqual(renamed.source, { sessionId: "chat-1" });
  assert.match((await call({ action: "save", id: renamed.id, html: "<b>3</b>" })).output, /already has this page/);
});

test("apps stay the turn's own person's: no person, a non-member and another person's id all fail", async (t) => {
  const { call, onlyApp } = fixture(t);
  await call({ action: "save", title: "Mine", html: "<i>a</i>" });
  const mine = await onlyApp();

  await assert.rejects(call({ action: "list" }, { actorUserId: undefined }), { code: "forbidden" });
  await assert.rejects(call({ action: "list" }, { actorUserId: "system:polyth-runtime" }), { code: "forbidden" });
  await assert.rejects(call({ action: "list" }, { actorUserId: "mallory" }), { code: "forbidden" });
  await assert.rejects(call({ action: "list" }, { spaceId: undefined }), { code: "invalid-input" });

  // Bob's view of Alice's app id is the same as an id that never existed.
  await assert.rejects(call({ action: "get", id: mine.id }, { actorUserId: "bob" }), { code: "not-found" });
  await assert.rejects(call({ action: "save", id: mine.id, html: "x" }, { actorUserId: "bob" }), { code: "not-found" });
  assert.equal((await call({ action: "list" }, { actorUserId: "bob" })).output, "No apps yet.");
});

test("in a chat others read, the tool sees only the apps saved from that chat", async (t) => {
  const { call, onlyApp, service } = fixture(t);
  await call({ action: "save", title: "Private diary", html: "<p>secret</p>" });
  const diary = await onlyApp();
  const team = { sessionId: "team" };

  assert.equal((await call({ action: "list" }, team)).output, "No apps yet.");
  await assert.rejects(call({ action: "get", id: diary.id }, team), { code: "not-found" });
  await assert.rejects(call({ action: "save", id: diary.id, html: "<p>x</p>" }, team), { code: "not-found" });

  assert.match((await call({ action: "save", title: "Team poll", html: "<p>poll</p>" }, team)).output, /Saved the app “Team poll”/);
  const listed = (await call({ action: "list" }, team)).output;
  assert.match(listed, /Team poll/);
  assert.doesNotMatch(listed, /Private diary/);
  // Alice's own chat still reaches both.
  assert.equal((await service.list(space("space", "alice"))).apps.length, 2);
  const own = (await call({ action: "list" })).output;
  assert.match(own, /Private diary/);
  assert.match(own, /Team poll/);
  assert.match((await call({ action: "get", id: diary.id })).output, /secret/);
});

test("file is read only from inside the chat's checkout", async (t) => {
  const { call, write, root } = fixture(t);
  writeFileSync(join(root, "secret.html"), "<p>outside</p>");
  write("notes.txt", "not a page");
  symlinkSync(join(root, "secret.html"), join(root, "project", "_out", "link.html"));

  for (const file of ["../secret.html", join(root, "secret.html"), "_out/../../secret.html", "_out//x.html"]) {
    await assert.rejects(call({ action: "save", title: "X", file }), { code: "invalid-input" }, file);
  }
  await assert.rejects(call({ action: "save", title: "X", file: "_out/link.html" }), { code: "invalid-input" });
  await assert.rejects(call({ action: "save", title: "X", file: "notes.txt" }), { code: "invalid-input" });
  await assert.rejects(call({ action: "save", title: "X", file: "_out/missing.html" }), { code: "not-found" });
  await assert.rejects(call({ action: "save", title: "X", file: "_out/a.html", html: "<p/>" }), { code: "invalid-input" });
  await assert.rejects(call({ action: "save", title: "X" }), { code: "invalid-input" });
  await assert.rejects(call({ action: "save", html: "<p/>" }), { code: "invalid-input" });
  await assert.rejects(call({ action: "drop" }), { code: "invalid-input" });
});

test("the package registers the tool and its behavior section on enable and withdraws both on disable", async () => {
  const registered: string[] = [];
  const sections: Array<() => string> = [];
  let changes = 0;
  const services = new Map<string, unknown>([
    [serverServiceKey("harness.capabilities").id, {
      register: (_owner: string, contribution: AgentCapabilityContribution) => {
        registered.push((contribution.descriptor as { name: string }).name);
        return { dispose: async () => { registered.splice(registered.indexOf((contribution.descriptor as { name: string }).name), 1); } };
      },
    }],
    [SERVER_BEHAVIOR_SECTIONS.id, {
      register: (_owner: string, section: () => string) => {
        sections.push(section);
        return { dispose: () => { sections.splice(sections.indexOf(section), 1); } };
      },
      changed: async () => { changes += 1; },
    }],
  ]);
  const host = { services: { get: (key: { id: string }) => services.get(key.id) } } as unknown as ServerPackageHost;
  const pkg = registerPackage(host);
  await pkg.onEnable!();
  await pkg.onEnable!();
  assert.deepEqual(registered, [PAGE_APPS_TOOL_NAME]);
  assert.deepEqual(sections.map((section) => section()), [PAGE_APPS_RULE]);
  await pkg.onDisable!();
  assert.deepEqual(registered, []);
  assert.deepEqual(sections, []);
  assert.equal(changes, 2);
});
