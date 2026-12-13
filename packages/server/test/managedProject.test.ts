import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { SpaceContext } from "@polyth/contracts";
import { createCanonicalSecurity } from "../src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../src/runtimeSecurity.ts";
import { createProjectService } from "../src/projects.ts";
import { canonicalProjectService } from "../src/projectResourceAuthority.ts";
import { limitedProjectsForActor } from "../src/accountLimits.ts";
import { managedFolderName, managedProjectLocation, parseManagedProjectInput, reserveManagedFolder } from "../src/managedProjects.ts";
import { projectRoutes } from "../src/routes/projects.ts";
import type { SpaceServicesFor } from "../src/spaceScope.ts";

function fixture(t: test.TestContext, opts: { canonical?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "polyth-managed-project-"));
  const storageDir = join(root, "spaces", "home");
  let dispose = () => {};
  if (opts.canonical !== false) {
    const security = createCanonicalSecurity({ dataDir: root, origin: "http://127.0.0.1:4400", localOnly: true, now: () => 1_000 });
    security.control.transaction(() => {
      for (const [id, name] of [["usr_owner", "Owner"], ["usr_member", "Member"], ["usr_viewer", "Viewer"]] as const) {
        security.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
        security.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, name);
      }
      security.control.run("INSERT INTO organizations(id,name,slug) VALUES('org_home','Home','home')");
      security.control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home','usr_owner','owner')");
      security.control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home','usr_member','member')");
      security.control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home','usr_viewer','guest')");
      security.control.run("INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES('spc_home','org_home','Home','home','shared',1,1)");
      security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_home','usr_owner','owner',1)");
      security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_home','usr_member','member',1)");
      security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_home','usr_viewer','viewer',1)");
    });
    const binding = bindCanonicalSecurity(security);
    dispose = () => { binding.dispose(); security.close(); };
  }
  // After the security bootstrap: it refuses to initialize over existing state.
  mkdirSync(storageDir, { recursive: true });
  const registry = createProjectService(root);
  const ctx = (userId: string, role: SpaceContext["role"] = "member"): SpaceContext => ({
    spaceId: "spc_home",
    spaceSlug: "home",
    userId,
    role,
    deployment: "local-trusted",
    storageDir,
  });
  t.after(() => {
    dispose();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, storageDir, registry, ctx };
}

/** Run as Polyth Desktop with a throwaway home directory. */
function asDesktop(t: test.TestContext): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "polyth-managed-home-")));
  const previous = { desktop: process.env.POLYTH_DESKTOP, home: process.env.HOME };
  process.env.POLYTH_DESKTOP = "1";
  process.env.HOME = home;
  t.after(() => {
    if (previous.desktop === undefined) delete process.env.POLYTH_DESKTOP;
    else process.env.POLYTH_DESKTOP = previous.desktop;
    if (previous.home === undefined) delete process.env.HOME;
    else process.env.HOME = previous.home;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test("on a server a new project gets its own folder in Space storage", async t => {
  const f = fixture(t);
  const composition = { version: 1 as const, directions: ["research" as const], packageOverrides: {} };
  const project = await canonicalProjectService(f.ctx("usr_member"), f.registry).createManaged!({ name: "Подорож до Італії", composition });

  assert.equal(project.name, "Подорож до Італії");
  assert.equal(project.spaceId, "spc_home");
  assert.deepEqual(project.composition, composition);
  assert.ok(existsSync(project.path), "the folder is created");
  assert.equal(dirname(project.path), join(realpathSync(f.storageDir), "projects"));
  assert.match(basename(project.path), /^[0-9a-f-]{36}$/, "the folder name carries no request text");
  assert.equal(existsSync(join(project.path, ".git")), false, "not a Git repository");
  assert.equal("managedOperation" in project, false, "the retry key stays server-side");
  assert.equal(project.personal, undefined, "it is an ordinary project");

  // It behaves as an ordinary project, visible beside the others.
  assert.deepEqual((await canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry).list()).map((p) => p.id), [project.id]);
});

test("on Desktop it is a readable folder under ~/Polyth, and same names never share one", async t => {
  const home = asDesktop(t);
  const f = fixture(t);
  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);

  const first = await service.createManaged!({ name: "Подорож до Італії" });
  assert.equal(first.path, join(home, "Polyth", "Подорож до Італії"));
  assert.ok(existsSync(first.path));

  const second = await service.createManaged!({ name: "Подорож до Італії" });
  assert.equal(second.path, join(home, "Polyth", "Подорож до Італії 2"));
  assert.equal(second.name, "Подорож до Італії", "the project keeps the chosen name");
  assert.notEqual(second.id, first.id);
});

test("a folder the person already has is never adopted", async t => {
  const home = asDesktop(t);
  const f = fixture(t);
  const mine = join(home, "Polyth", "Рецепти");
  mkdirSync(mine, { recursive: true });
  writeFileSync(join(mine, "борщ.txt"), "мій файл");

  const project = await canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry).createManaged!({ name: "Рецепти" });

  assert.equal(project.path, join(home, "Polyth", "Рецепти 2"));
  assert.deepEqual(readdirSync(project.path), []);
});

test("a registered path whose folder was deleted is not handed to a new project", async t => {
  const home = asDesktop(t);
  const f = fixture(t);
  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const first = await service.createManaged!({ name: "Дім" });
  rmSync(first.path, { recursive: true, force: true });

  const second = await service.createManaged!({ name: "Дім" });

  assert.notEqual(second.id, first.id);
  assert.equal(second.path, join(home, "Polyth", "Дім 2"));
});

test("a resend after a lost response returns the first project and makes no second folder", async t => {
  const home = asDesktop(t);
  const f = fixture(t);
  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const input = { name: "Фінанси", clientOperationId: "op-11111111" };

  const [first, concurrent] = await Promise.all([service.createManaged!(input), service.createManaged!(input)]);
  const resent = await service.createManaged!(input);

  assert.equal(concurrent.id, first.id);
  assert.equal(resent.id, first.id);
  assert.deepEqual(readdirSync(join(home, "Polyth")), ["Фінанси"], "the losing resend gave its folder back");
  assert.equal((await service.list()).length, 1);
});

test("another person's retry key finds nothing of yours", async t => {
  const f = fixture(t);
  const input = { name: "Фінанси", clientOperationId: "op-22222222" };

  const owner = await canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry).createManaged!(input);
  const member = await canonicalProjectService(f.ctx("usr_member"), f.registry).createManaged!(input);

  assert.notEqual(member.id, owner.id);
  assert.notEqual(member.path, owner.path);
});

test("a failed provision takes its folder back", async t => {
  const home = asDesktop(t);
  const f = fixture(t, { canonical: false });
  const failing = Object.create(f.registry) as typeof f.registry;
  failing.provision = async () => { throw new Error("disk trouble"); };

  await assert.rejects(canonicalProjectService(f.ctx("usr_owner", "owner"), failing).createManaged!({ name: "Нотатки" }), /disk trouble/);

  assert.deepEqual(readdirSync(join(home, "Polyth")), []);
});

test("a viewer and a project-limited account cannot create one", async t => {
  const f = fixture(t);
  await assert.rejects(
    canonicalProjectService(f.ctx("usr_viewer", "viewer"), f.registry).createManaged!({ name: "Ні" }),
    (error: { code?: string }) => error.code === "forbidden",
  );

  const limited = limitedProjectsForActor(
    f.ctx("usr_member"),
    canonicalProjectService(f.ctx("usr_member"), f.registry),
    () => ({ projects: ["some-other-project"], createProjects: null, harnesses: null, messagesPerDay: null, chatsPerDay: null }),
  );
  await assert.rejects(limited.createManaged!({ name: "Ні" }), (error: { code?: string }) => error.code === "forbidden");

  assert.equal(existsSync(join(f.storageDir, "projects")), false, "a refused caller creates no folder");
});

test("it also works without the canonical resource authority", async t => {
  const f = fixture(t, { canonical: false });
  const project = await canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry).createManaged!({ name: "Дім" });
  assert.ok(project.path.startsWith(realpathSync(f.storageDir) + sep + "projects" + sep), project.path);
  await assert.rejects(
    canonicalProjectService(f.ctx("usr_viewer", "viewer"), f.registry).createManaged!({ name: "Ні" }),
    (error: { code?: string }) => error.code === "forbidden",
  );
});

test("a symlink planted at the storage root cannot move the folder out of the Space", async t => {
  const f = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), "polyth-managed-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, join(f.storageDir, "projects"));

  await assert.rejects(
    canonicalProjectService(f.ctx("usr_member"), f.registry).createManaged!({ name: "Втеча" }),
    (error: { code?: string }) => error.code === "invalid-path",
  );
  assert.deepEqual(readdirSync(outside), []);
});

test("a project name becomes one safe folder name", () => {
  assert.equal(managedFolderName("Подорож до Італії"), "Подорож до Італії");
  // Traversal cannot survive: separators are gone and leading dots are stripped.
  assert.equal(managedFolderName("../../etc/passwd"), "etc passwd");
  assert.equal(managedFolderName("..\\..\\Windows"), "Windows");
  assert.equal(managedFolderName("..."), "Project");
  assert.equal(managedFolderName("  /  "), "Project");
  assert.equal(managedFolderName("a:b*c?d\"e<f>g|h"), "a b c d e f g h");
  assert.equal(managedFolderName("nul\0byte"), "nul byte");
  // A right-to-left override could make a folder read as something else.
  assert.equal(managedFolderName("invoice‮txt.exe"), "invoice txt.exe");
  assert.equal(managedFolderName("trailing dots..."), "trailing dots");
  assert.equal(managedFolderName("CON"), "Project CON");
  assert.equal(managedFolderName("lpt1.txt"), "Project lpt1.txt");

  const long = managedFolderName("щ".repeat(150));
  assert.ok(Buffer.byteLength(long) <= 200);
  const emoji = managedFolderName("📁".repeat(120));
  assert.ok(Buffer.byteLength(emoji) <= 200);
  assert.ok(!emoji.includes("�"), "no character is cut in half");
});

test("a request is rejected before any folder exists", () => {
  for (const name of [undefined, "", "   ", 7, "x".repeat(121)]) {
    assert.throws(() => parseManagedProjectInput({ name } as never), (error: { code?: string }) => error.code === "invalid-input");
  }
  for (const clientOperationId of ["short", "../../x-long-enough", 7]) {
    assert.throws(() => parseManagedProjectInput({ name: "Так", clientOperationId } as never), (error: { code?: string }) => error.code === "invalid-input");
  }
  assert.throws(() => parseManagedProjectInput({ name: "Так", composition: { version: 2 } } as never), (error: { code?: string }) => error.code === "invalid-input");
  assert.deepEqual(parseManagedProjectInput({ name: "  Дім   мій " }), { name: "Дім мій" });
});

test("reserving a folder gives up instead of looping forever", t => {
  const parent = mkdtempSync(join(tmpdir(), "polyth-managed-reserve-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  assert.throws(() => reserveManagedFolder(parent, "Дім", () => true), (error: { code?: string }) => error.code === "conflict");
});

test("the route ignores a client path, and reports what the deployment allows", async t => {
  const f = fixture(t);
  const ctx = f.ctx("usr_member");
  const spaces = (() => ({ projects: canonicalProjectService(ctx, f.registry) })) as unknown as SpaceServicesFor;
  const route = projectRoutes(spaces);
  const call = async (method: string, input: Record<string, unknown> = {}) => {
    let reply: { status: number; body: unknown } | undefined;
    const handled = await route({
      path: "/api/projects/managed",
      method,
      space: ctx,
      body: async () => input,
      json: (status: number, body: unknown) => { reply = { status, body }; },
    } as never);
    assert.equal(handled, true);
    return reply!;
  };

  const outside = join(f.root, "outside");
  const created = await call("POST", { name: "Дім", path: outside });
  assert.equal(created.status, 200);
  assert.ok((created.body as { path: string }).path.startsWith(join(realpathSync(f.storageDir), "projects")));
  assert.equal(existsSync(outside), false);

  assert.deepEqual((await call("GET")).body, { canChooseFolder: true });
});

test("a sandboxed deployment offers no folder picker, and only Desktop names a home folder", t => {
  assert.deepEqual(managedProjectLocation({ deployment: "multi-tenant-sandboxed" }), { canChooseFolder: false });
  assert.deepEqual(managedProjectLocation({ deployment: "server-trusted" }), { canChooseFolder: true });
  asDesktop(t);
  assert.deepEqual(managedProjectLocation({ deployment: "local-trusted" }), { canChooseFolder: true, rootLabel: "~/Polyth" });
});

// ---- project templates -------------------------------------------------------

const templated = (template: string, directions: Array<"research"> = []) =>
  ({ version: 1 as const, directions, packageOverrides: {}, template });

test("a composition patch can never add, change or remove the template", async t => {
  const f = fixture(t);
  f.registry.projectTemplates.register("coach", { id: "coach.home" });
  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const plain = await service.createManaged!({ name: "Plain" });
  const made = await service.createManaged!({ name: "Made", composition: templated("coach.home") });
  assert.equal(made.composition?.template, "coach.home");

  const added = await service.update!(plain.id, { composition: templated("coach.home") });
  assert.equal(added.composition?.template, undefined, "cannot add");
  const changed = await service.update!(made.id, { composition: templated("other.one", ["research"]) });
  assert.equal(changed.composition?.template, "coach.home", "cannot change");
  assert.deepEqual(changed.composition?.directions, ["research"], "the rest of the patch applies");
  const removed = await service.update!(made.id, { composition: { version: 1, directions: [], packageOverrides: {} } });
  assert.equal(removed.composition?.template, "coach.home", "cannot remove");
  const cleared = await service.update!(made.id, { composition: null });
  assert.deepEqual(cleared.composition, { version: 1, directions: [], packageOverrides: {}, template: "coach.home" });
});

test("an unregistered template is refused, and so is one on an add by folder", async t => {
  for (const canonical of [true, false]) {
    const f = fixture(t, { canonical });
    const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
    await assert.rejects(
      service.createManaged!({ name: "X", composition: templated("nobody.home") }),
      (error: { code?: string }) => error.code === "invalid-input",
    );
    const folder = join(f.root, "folder");
    mkdirSync(folder);
    f.registry.projectTemplates.register("coach", { id: "coach.home" });
    const forSpace = f.registry.forSpace(f.ctx("usr_owner", "owner"));
    await assert.rejects(forSpace.add(folder, "F", templated("coach.home")), (error: { code?: string }) => error.code === "invalid-input");
    await assert.rejects(forSpace.create(join(f.root, "new"), "F", templated("coach.home")), (error: { code?: string }) => error.code === "invalid-input");
  }
});

test("a disposed registration no longer offers its template", async t => {
  const f = fixture(t);
  const dispose = f.registry.projectTemplates.register("coach", { id: "coach.home" });
  const second = f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
  dispose();
  assert.equal(f.registry.projectTemplates.get("coach.home")?.visibility, "private", "a stale dispose leaves the newer one");
  second();
  assert.equal(f.registry.projectTemplates.get("coach.home"), undefined);
});

test("a private template project is its creator's alone, and a person may make several", async t => {
  const f = fixture(t);
  f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
  const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
  const owner = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);

  const first = await member.createManaged!({ name: "One", composition: templated("coach.home"), clientOperationId: "op-33333333" });
  const second = await member.createManaged!({ name: "Two", composition: templated("coach.home") });
  assert.notEqual(second.id, first.id);
  assert.equal(first.personal, undefined, "not the Personal project");
  assert.equal(first.composition?.template, "coach.home");

  assert.deepEqual((await member.list()).map((p) => p.id).sort(), [first.id, second.id].sort());
  assert.equal((await member.get(first.id))?.id, first.id);
  // Another member of the same Space sees neither, as if they did not exist.
  assert.deepEqual((await owner.list()).map((p) => p.id), []);
  // The service answers a missing id with undefined and a foreign private one
  // with `not-found` (as for the Personal project); both are a 404 at the route.
  const outcome = (read: Promise<unknown>) => read.then((p) => (p === undefined ? "not-found" : "found"), (e: { code?: string }) => e.code);
  assert.equal(await outcome(owner.get(first.id)), "not-found");
  assert.equal(await outcome(owner.get("00000000-0000-4000-8000-000000000000")), "not-found");

  const resent = await member.createManaged!({ name: "One", composition: templated("coach.home"), clientOperationId: "op-33333333" });
  assert.equal(resent.id, first.id, "a retry returns the same project");
  assert.deepEqual((await owner.list()).map((p) => p.id), [], "and it stays private");
});

test("only the package holding a template can list its projects and their owners", async t => {
  const f = fixture(t);
  f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
  f.registry.projectTemplates.register("notes", { id: "notes.shared" });
  const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
  const mine = await member.createManaged!({ name: "One", composition: templated("coach.home") });
  const shared = await member.createManaged!({ name: "Shared", composition: templated("notes.shared") });
  await member.createManaged!({ name: "Plain" });

  assert.deepEqual(f.registry.projectsOfTemplate("coach.home", "coach"), [
    { id: mine.id, spaceId: mine.spaceId, ownerUserId: "usr_member" },
  ]);
  // A Space-visible template's project has no single owner.
  assert.deepEqual(f.registry.projectsOfTemplate("notes.shared", "notes"), [{ id: shared.id, spaceId: shared.spaceId }]);
  // Another package, or a template nobody holds, learns nothing.
  assert.deepEqual(f.registry.projectsOfTemplate("coach.home", "notes"), []);
  assert.deepEqual(f.registry.projectsOfTemplate("coach.gone", "coach"), []);
  f.registry.projectTemplates.dropOwner("coach");
  assert.deepEqual(f.registry.projectsOfTemplate("coach.home", "coach"), [], "a dropped registration answers nothing");
});

test("a system principal and a viewer cannot make a private template project", async t => {
  const f = fixture(t);
  f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
  const input = { name: "No", composition: templated("coach.home") };
  await assert.rejects(canonicalProjectService(f.ctx("system:runtime", "member"), f.registry).createManaged!(input),
    (error: { code?: string }) => error.code === "forbidden");
  await assert.rejects(canonicalProjectService(f.ctx("usr_viewer", "viewer"), f.registry).createManaged!(input),
    (error: { code?: string }) => error.code === "forbidden");
});

test("a space-visibility template makes an ordinary managed project", async t => {
  for (const canonical of [true, false]) {
    const f = fixture(t, { canonical });
    f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "space" });
    const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
    const project = await member.createManaged!({ name: "Shared", composition: templated("coach.home") });
    assert.equal(project.composition?.template, "coach.home");
    assert.deepEqual((await canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry).list()).map((p) => p.id), [project.id]);
  }
});

test("a private template works without the resource authority", async t => {
  const f = fixture(t, { canonical: false });
  f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const a = await service.createManaged!({ name: "A", composition: templated("coach.home"), clientOperationId: "op-44444444" });
  const b = await service.createManaged!({ name: "B", composition: templated("coach.home") });
  assert.notEqual(a.id, b.id);
  assert.equal((await service.createManaged!({ name: "A", composition: templated("coach.home"), clientOperationId: "op-44444444" })).id, a.id);
});

// ---- review round: ownership, erasure and the private folder ----------------

import { erasePrivateChats, privateDataBytes } from "../src/routes/privateData.ts";

test("a private template project is erased and counted with its owner's private data, and no one else's", async t => {
  const f = fixture(t);
  f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
  const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
  const owner = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const mine = await member.createManaged!({ name: "Mine", composition: templated("coach.home") });
  const theirs = await owner.createManaged!({ name: "Theirs", composition: templated("coach.home") });
  writeFileSync(join(mine.path, "note.txt"), "x".repeat(100));
  writeFileSync(join(theirs.path, "note.txt"), "y".repeat(40));
  const deps = { sessions: { list: async () => [] }, store: {}, measures: [], projects: f.registry } as never;

  assert.equal(await privateDataBytes("usr_member", deps), 100, "the size report includes it");
  assert.equal(await privateDataBytes("usr_owner", deps), 40);
  assert.equal("privateOwner" in mine, false, "the owner never shows in the public project");

  const removed: string[] = [];
  const result = await erasePrivateChats("usr_member", {
    projects: f.registry,
    deleteChat: async () => {},
    store: { projections: async () => [] },
    removeProject: async (project: { id: string }) => { removed.push(project.id); await f.registry.remove(project.id); },
  } as never);
  assert.deepEqual(result, { chats: 0, rooms: 1, failed: 0 });
  assert.deepEqual(removed, [mine.id]);
  assert.equal(existsSync(mine.path), false, "the folder is gone");
  assert.equal(f.registry.projectById(mine.id), undefined, "and the row");
  assert.equal(existsSync(theirs.path), true, "another person's project is untouched");
  assert.equal(f.registry.projectById(theirs.id)?.id, theirs.id);
});

test("template ids belong to their package; a disabled package's templates go with it", async t => {
  const f = fixture(t);
  const templates = f.registry.projectTemplates;
  assert.throws(() => templates.register("coach", { id: "other.home" }), (e: { code?: string }) => e.code === "invalid-input");
  const first = templates.register("coach", { id: "coach.home" });
  assert.throws(() => templates.register("coach-two", { id: "coach.home" }), (e: { code?: string }) => e.code === "invalid-input", "prefix of another package");
  assert.doesNotThrow(() => templates.register("coach", { id: "coach.home", visibility: "private" }), "the same owner replaces");
  assert.equal(templates.get("coach.home")?.visibility, "private");
  first();
  // A different owner whose id is within its own namespace cannot take it either.
  const held = templates.register("coach", { id: "coach" });
  templates.register("coach.extra", { id: "coach.extra.x" });
  assert.throws(() => templates.register("coach.extra", { id: "coach.extra.x" }) && templates.register("coach", { id: "coach.extra.x" }), (e: { code?: string }) => e.code === "conflict");
  held();

  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  templates.register("coach", { id: "coach.home" });
  await service.createManaged!({ name: "Ok", composition: templated("coach.home") });
  templates.dropOwner("coach");
  await assert.rejects(
    service.createManaged!({ name: "After", composition: templated("coach.home") }),
    (error: { code?: string }) => error.code === "invalid-input",
  );
});

test("a private project cannot get a private room", async t => {
  const f = fixture(t);
  f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
  const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
  const project = await member.createManaged!({ name: "Mine", composition: templated("coach.home") });
  await assert.rejects(member.ensurePrivateRoom!(project.id), (error: { code?: string }) => error.code === "conflict");
});

test("a private template's folder is in the reserved personal storage, beside the Personal folder", async t => {
  for (const desktop of [false, true]) await t.test(desktop ? "on Desktop" : "on a server", async (t) => {
    if (desktop) asDesktop(t);
    const f = fixture(t);
    f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
    f.registry.projectTemplates.register("coach", { id: "coach.open" });
    const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
    const input = { name: "Mine", composition: templated("coach.home"), clientOperationId: "op-55555555" };
    const project = await member.createManaged!(input);
    const personalRoot = join(realpathSync(f.storageDir), "personal");
    assert.ok(project.path.startsWith(personalRoot + sep), project.path);
    assert.equal(f.registry.reservedForPersonal(project.path), true);
    const personal = await member.ensurePersonal!("Me").catch(() => undefined);
    if (personal) assert.equal(project.path.startsWith(personal.path + sep), false, "never inside the Personal folder");
    assert.notEqual(dirname(project.path), join(personalRoot));
    assert.equal(basename(dirname(dirname(project.path))), "personal");
    assert.equal((await member.createManaged!(input)).path, project.path, "a retry returns the same folder");
    const second = await member.createManaged!({ name: "Mine", composition: templated("coach.home") });
    assert.notEqual(second.path, project.path, "unique per project");

    // Another member cannot add it, and the answer does not tell whether it exists.
    const other = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
    const answer = (path: string) => other.add(path).then(() => "added", (e: { code?: string; message?: string }) => `${e.code}:${e.message}`);
    const absent = join(personalRoot, "nobody", "nothing");
    assert.equal(await answer(project.path), await answer(absent));
    assert.match(await answer(project.path), /^invalid-path:/);

    // A space template keeps today's location.
    const open = await member.createManaged!({ name: "Open", composition: templated("coach.open") });
    assert.equal(open.path.startsWith(personalRoot + sep), false);
  });
});

test("a failed private create takes its folder back", async t => {
  const f = fixture(t, { canonical: false });
  f.registry.projectTemplates.register("coach", { id: "coach.home", visibility: "private" });
  const failing = Object.create(f.registry) as typeof f.registry;
  failing.provision = async () => { throw new Error("disk trouble"); };
  await assert.rejects(
    canonicalProjectService(f.ctx("usr_owner", "owner"), failing).createManaged!({ name: "X", composition: templated("coach.home") }),
    /disk trouble/,
  );
  const base = join(f.storageDir, "personal");
  const leftovers = existsSync(base) ? readdirSync(base).flatMap((dir) => readdirSync(join(base, dir))) : [];
  assert.deepEqual(leftovers, []);
});

test("a package rename moves the template id's prefix like its package choices", async t => {
  const f = fixture(t);
  f.registry.projectTemplates.register("old-coach", { id: "old-coach.home" });
  f.registry.projectTemplates.register("old-coachx", { id: "old-coachx.home" });
  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const a = await service.createManaged!({ name: "A", composition: { ...templated("old-coach.home"), packageOverrides: { "old-coach": "include" } } });
  const b = await service.createManaged!({ name: "B", composition: templated("old-coachx.home") });
  const c = await service.createManaged!({ name: "C" });
  assert.equal(f.registry.renamePackageChoices([{ id: "coach", formerIds: ["old-coach"] }]), 1);
  const after = (id: string) => f.registry.projectById(id)?.composition;
  assert.equal(after(a.id)?.template, "coach.home");
  assert.deepEqual(after(a.id)?.packageOverrides, { coach: "include" });
  assert.equal(after(b.id)?.template, "old-coachx.home", "another package's prefix is not touched");
  assert.equal(after(c.id), undefined);
});

test("a template's onProjectCreated runs once after managed creation, and a failure never fails creation", async t => {
  for (const canonical of [true, false]) {
    const f = fixture(t, { canonical });
    const seen: Array<{ id: string; spaceId: string; ownerUserId: string }> = [];
    let fail = false;
    f.registry.projectTemplates.register("coach", {
      id: "coach.home",
      onProjectCreated: (project) => { seen.push(project); if (fail) throw new Error("package broke"); },
    });
    const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
    const made = await service.createManaged!({ name: "One", composition: templated("coach.home"), clientOperationId: "op-44444444" });
    assert.deepEqual(seen, [{ id: made.id, spaceId: made.spaceId, ownerUserId: "usr_owner" }]);
    // An idempotent replay does not announce the project again.
    await service.createManaged!({ name: "One", composition: templated("coach.home"), clientOperationId: "op-44444444" });
    assert.equal(seen.length, 1);
    fail = true;
    const second = await service.createManaged!({ name: "Two", composition: templated("coach.home") });
    assert.ok(second.id, "creation succeeds although the hook threw");
    assert.equal(seen.length, 2);
    // An ordinary managed project calls nothing.
    await service.createManaged!({ name: "Plain" });
    assert.equal(seen.length, 2);
  }
});
