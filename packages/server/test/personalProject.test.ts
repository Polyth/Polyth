import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { SpaceContext } from "@polyth/contracts";
import { createCanonicalSecurity } from "../src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../src/runtimeSecurity.ts";
import { createProjectService } from "../src/projects.ts";
import { canonicalProjectService } from "../src/projectResourceAuthority.ts";
import { limitedProjectsForActor, setPrivateRoomParentLookup } from "../src/accountLimits.ts";
import { projectPresence } from "../src/sessionSharing.ts";

function fixture(t: test.TestContext, opts: { canonical?: boolean; caseInsensitivePaths?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "polyth-personal-project-"));
  const storageDir = join(root, "spaces", "home");
  let dispose = () => {};
  let security: ReturnType<typeof createCanonicalSecurity> | undefined;
  if (opts.canonical !== false) {
    const created = createCanonicalSecurity({ dataDir: root, origin: "http://127.0.0.1:4400", localOnly: true, now: () => 1_000 });
    security = created;
    created.control.transaction(() => {
      for (const [id, name] of [["usr_owner", "Owner"], ["usr_member", "Member"], ["usr_viewer", "Viewer"]] as const) {
        created.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
        created.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, name);
      }
      created.control.run("INSERT INTO organizations(id,name,slug) VALUES('org_home','Home','home')");
      created.control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home','usr_owner','owner')");
      created.control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home','usr_member','member')");
      created.control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home','usr_viewer','guest')");
      created.control.run("INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES('spc_home','org_home','Home','home','shared',1,1)");
      created.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_home','usr_owner','owner',1)");
      created.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_home','usr_member','member',1)");
      created.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_home','usr_viewer','viewer',1)");
    });
    const binding = bindCanonicalSecurity(created);
    dispose = () => { binding.dispose(); created.close(); };
  }
  // After the security bootstrap: it refuses to initialize over existing state.
  mkdirSync(storageDir, { recursive: true });
  const registry = createProjectService(root, opts.caseInsensitivePaths === undefined ? {} : { caseInsensitivePaths: opts.caseInsensitivePaths });
  setPrivateRoomParentLookup((id) => registry.parentOfRoom(id));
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
  return { root, storageDir, security, registry, ctx };
}

test("a person's first-run personal project is a private folder inside Space storage", async t => {
  const f = fixture(t);
  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const project = await service.ensurePersonal!("Особисте");

  assert.equal(project.personal, true);
  assert.equal(project.name, "Особисте");
  assert.equal(project.spaceId, "spc_home");
  assert.ok(existsSync(project.path), "the folder is created");
  assert.ok(project.path.startsWith(realpathSync(f.storageDir) + sep + "personal" + sep), project.path);
  assert.ok(!project.path.includes("usr_owner"), "no principal id text in the path");
  assert.equal(existsSync(join(project.path, ".git")), false, "not a Git repository");
  assert.equal("personalOwner" in project, false, "the owner stays server-side");
  assert.equal(project.icon, "/assets/project-icons/user.svg");

  const resource = f.security!.resources.resource(project.id);
  assert.equal(resource?.visibility, "private");
  assert.equal(resource?.ownerPrincipalId, "usr_owner");
  assert.equal(resource?.lifecycle, "active");

  // Idempotent: the same row, even across a fresh scoped view.
  const again = await canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry).ensurePersonal!();
  assert.equal(again.id, project.id);
  assert.deepEqual((await service.list()).map((row) => row.id), [project.id]);
});

test("only its owner can see a personal project; every member gets their own", async t => {
  const f = fixture(t);
  const owner = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
  const mine = await owner.ensurePersonal!();

  // Someone else's personal project is not a project the member can see, so
  // it neither shows up nor blocks the member's own first run.
  assert.deepEqual(await member.list(), []);
  assert.equal(await member.get(mine.id).catch((error: { code?: string }) => error.code), "not-found");
  const theirs = await member.ensurePersonal!();
  assert.notEqual(theirs.id, mine.id);
  assert.notEqual(theirs.path, mine.path);
  assert.deepEqual((await member.list()).map((row) => row.id), [theirs.id]);
  assert.deepEqual((await owner.list()).map((row) => row.id), [mine.id]);
});

test("a personal project is a first-run start, refused once another project is visible", async t => {
  const f = fixture(t);
  const service = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const work = mkdtempSync(join(tmpdir(), "polyth-first-run-work-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  await service.add(work, "Work");
  await assert.rejects(service.ensurePersonal!(), (error: { code?: string }) => error.code === "conflict");
  assert.equal(f.registry.personalProject("spc_home", "usr_owner"), undefined);
});

test("viewers, system principals and project-limited accounts get no personal project", async t => {
  const f = fixture(t);
  await assert.rejects(
    canonicalProjectService(f.ctx("usr_viewer", "viewer"), f.registry).ensurePersonal!(),
    (error: { code?: string }) => error.code === "forbidden",
  );
  await assert.rejects(
    canonicalProjectService(f.ctx("system:polyth-runtime", "owner"), f.registry).ensurePersonal!(),
    (error: { code?: string }) => error.code === "forbidden",
  );
  const limited = limitedProjectsForActor(
    f.ctx("usr_member"),
    canonicalProjectService(f.ctx("usr_member"), f.registry),
    () => ({ projects: ["some-other-project"], createProjects: null, harnesses: null, messagesPerDay: null, chatsPerDay: null }),
  );
  await assert.rejects(limited.ensurePersonal!(), (error: { code?: string }) => error.code === "forbidden");
  assert.equal(f.registry.personalProject("spc_home", "usr_member"), undefined);
});

test("nobody can register a personal folder as an ordinary project", async t => {
  const f = fixture(t);
  const owner = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const mine = await owner.ensurePersonal!();
  const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
  const refused = (error: { code?: string; message?: string }) =>
    error.code === "invalid-path" && error.message === "this folder is reserved for a personal project";
  // Existing and not-yet-created personal folders answer the same way.
  await assert.rejects(member.add(mine.path, "Squat"), refused);
  await assert.rejects(member.add(join(f.storageDir, "personal", "0".repeat(32)), "Probe"), refused);
  await assert.rejects(owner.add(join(mine.path, "inner"), "Inner"), refused);
  assert.deepEqual((await member.list()).map((row) => row.id), []);
});

test("on a case-insensitive volume another spelling of a personal or data folder is refused too", async t => {
  const f = fixture(t, { caseInsensitivePaths: true });
  const owner = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const mine = await owner.ensurePersonal!();
  const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
  const refused = (error: { code?: string; message?: string }) =>
    error.code === "invalid-path" && error.message === "this folder is reserved for a personal project";
  const respell = (path: string) => path.slice(0, f.root.length) + path.slice(f.root.length).toUpperCase();
  await assert.rejects(member.add(respell(mine.path), "Squat"), refused);
  await assert.rejects(member.add(join(f.root, "Spaces", "HOME", "Personal", "0".repeat(32)), "Probe"), refused);
  assert.equal(f.registry.reservedForPersonal(respell(mine.path)), true);
  assert.equal(f.registry.holdsServerData(join(f.root, "SPACES")), true);
  assert.deepEqual((await member.list()).map((row) => row.id), []);
});

test("a case-sensitive volume keeps other spellings apart", async t => {
  const f = fixture(t, { caseInsensitivePaths: false });
  assert.equal(f.registry.reservedForPersonal(join(f.root, "spaces", "home", "PERSONAL", "x")), false);
  assert.equal(f.registry.reservedForPersonal(join(f.root, "spaces", "home", "personal", "x")), true);
});

test("nobody can register the server's data folder; a parent of it is an ordinary project", async t => {
  const f = fixture(t);
  const owner = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  for (const path of [f.root, join(f.root, "spaces"), f.storageDir]) {
    await assert.rejects(owner.add(path), (error: { code?: string }) => error.code === "invalid-path", path);
  }
  // Answers the same whether or not the folder exists.
  await assert.rejects(owner.add(join(f.root, "no-such-folder")), (error: { code?: string }) => error.code === "invalid-path");
  await assert.rejects(owner.create(join(f.root, "no-such-folder")), (error: { code?: string }) => error.code === "invalid-path");
  const outside = mkdtempSync(join(tmpdir(), "polyth-outside-data-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  assert.equal((await owner.add(outside)).path, resolve(outside));
});

test("a blank or oversized name falls back to the default", async t => {
  const f = fixture(t);
  const project = await canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry).ensurePersonal!("   ");
  assert.equal(project.name, "Personal");
});

test("without the resource authority, other people's personal projects still don't block a first run", async t => {
  const f = fixture(t, { canonical: false });
  const owner = canonicalProjectService(f.ctx("usr_owner", "owner"), f.registry);
  const member = canonicalProjectService(f.ctx("usr_member"), f.registry);
  const mine = await owner.ensurePersonal!();
  const theirs = await member.ensurePersonal!();
  assert.notEqual(mine.id, theirs.id);
  assert.equal((await owner.ensurePersonal!()).id, mine.id);
  const work = join(f.root, "work");
  mkdirSync(work, { recursive: true });
  await f.registry.forSpace({ spaceId: "spc_home" }).add(work, "Work");
  await assert.rejects(
    canonicalProjectService(f.ctx("usr_viewer", "member"), f.registry).ensurePersonal!(),
    (error: { code?: string }) => error.code === "conflict",
  );
});

test("a private room belongs to one person: its folder, list and resource keep everyone else out", async (t) => {
  const { registry, ctx, security } = fixture(t);
  const owner = canonicalProjectService(ctx("usr_owner", "owner"), registry);
  const member = canonicalProjectService(ctx("usr_member"), registry);
  const viewer = canonicalProjectService(ctx("usr_viewer", "viewer"), registry);
  const shared = await owner.create(join(mkdtempSync(join(tmpdir(), "polyth-room-")), "wellness"), "Wellness");

  const room = await member.ensurePrivateRoom!(shared.id);
  assert.equal(room.parentProjectId, shared.id);
  assert.equal(room.name, "Wellness");
  assert.ok(room.path.includes(`${sep}personal${sep}`));
  assert.ok(existsSync(room.path));
  assert.equal((await member.ensurePrivateRoom!(shared.id)).id, room.id, "one room per person and project");

  // On nobody's project list, not even its owner's.
  assert.ok(!(await member.list()).some((project) => project.id === room.id));
  assert.ok(!(await owner.list()).some((project) => project.id === room.id));
  // The owner of the Space cannot open or find it, and gets their own room.
  assert.equal(await owner.get(room.id).catch((error: { code?: string }) => error.code), "not-found");
  assert.deepEqual((await owner.privateRooms!(shared.id)).map((row) => row.id), []);
  // Settings are no back door: a foreign room reads as missing, and can't be written.
  assert.equal(await owner.getPresentationSettings!(room.id).catch((error: { code?: string }) => error.code), "not-found");
  await assert.rejects(owner.putPresentationSettings!(room.id, {} as never, 0), (error: { code?: string }) => error.code === "not-found");
  assert.deepEqual((await member.privateRooms!(shared.id)).map((row) => row.id), [room.id]);
  assert.notEqual((await owner.ensurePrivateRoom!(shared.id)).id, room.id);
  // The folder can't be registered by anyone else, existing or not.
  await assert.rejects(owner.add(room.path), (error: { code?: string }) => error.code === "invalid-path");
  // A viewer doesn't get one; a room or personal project doesn't nest.
  await assert.rejects(viewer.ensurePrivateRoom!(shared.id), (error: { code?: string }) => error.code === "forbidden");
  await assert.rejects(member.ensurePrivateRoom!(room.id), (error: { code?: string }) => error.code === "conflict");

  // The shell's own list carries the room for its owner, and who else is here.
  const shell = await member.listForShell!();
  assert.equal(shell.find((project) => project.id === shared.id)?.sharedWith, 2);
  assert.equal(shell.find((project) => project.id === shared.id)?.othersHere, true, "its owner is here");
  assert.ok(shell.some((project) => project.id === room.id));
  assert.ok(!(await viewer.listForShell!()).some((project) => project.parentProjectId));
  void security;
});

test("being able to open a project isn't being in it: only a chat, a room or a grant says someone is", async (t) => {
  const { registry, ctx } = fixture(t);
  const owner = canonicalProjectService(ctx("usr_owner", "owner"), registry);
  const member = canonicalProjectService(ctx("usr_member"), registry);
  const shared = await owner.create(join(mkdtempSync(join(tmpdir(), "polyth-here-")), "alone"), "Alone");
  const entry = async () => (await owner.listForShell!()).find((project) => project.id === shared.id)!;

  // Others can open it, nobody else works in it: the owner is alone.
  assert.equal((await entry()).sharedWith, 2);
  assert.equal((await entry()).othersHere, undefined);

  // A room of someone else's counts, and says nothing more than that.
  const room = await member.ensurePrivateRoom!(shared.id);
  assert.equal((await entry()).othersHere, true);
  assert.ok(!(await owner.listForShell!()).some((project) => project.id === room.id));
});

test("who is in a project is read again only after a write, and a room's project every time", async (t) => {
  const { registry, ctx, security } = fixture(t);
  const owner = canonicalProjectService(ctx("usr_owner", "owner"), registry);
  const member = canonicalProjectService(ctx("usr_member"), registry);
  const shared = await owner.create(join(mkdtempSync(join(tmpdir(), "polyth-here-")), "kept"), "Kept");
  const here = () => [...projectPresence("spc_home")(shared.id)].sort();
  assert.deepEqual(here(), ["usr_owner"]);

  const control = security!.control;
  const all = control.all;
  let reads = 0;
  control.all = ((sql: string, ...params: Parameters<typeof all> extends [string, ...infer P] ? P : never) => {
    if (sql.includes("FROM resources")) reads++;
    return all(sql, ...params);
  }) as typeof all;
  t.after(() => { control.all = all; });
  for (let i = 0; i < 5; i++) here();
  assert.equal(reads, 0, "nothing was written, so nothing is read again");

  const room = await member.ensurePrivateRoom!(shared.id);
  assert.deepEqual(here(), ["usr_member", "usr_owner"], "a write shows at once");
  // The registry lets a room go without a write here (its project was removed).
  setPrivateRoomParentLookup(() => undefined);
  assert.deepEqual(here(), ["usr_owner"], "and so does the registry");
  setPrivateRoomParentLookup((id) => registry.parentOfRoom(id));
  assert.equal(registry.parentOfRoom(room.id), shared.id);
  assert.deepEqual(here(), ["usr_member", "usr_owner"]);
});

test("someone's own chat puts them in a project", async (t) => {
  const { registry, ctx, security } = fixture(t);
  const owner = canonicalProjectService(ctx("usr_owner", "owner"), registry);
  const shared = await owner.create(join(mkdtempSync(join(tmpdir(), "polyth-here-")), "chat"), "Chat");
  const entry = async () => (await owner.listForShell!()).find((project) => project.id === shared.id)!;
  assert.equal((await entry()).othersHere, undefined);
  const insert = (id: string, person: string, lifecycle: string) => security!.control.transaction(() => security!.control.run(
    `INSERT INTO resources(id,kind,org_id,space_id,parent_id,owner_principal_id,created_by,visibility,lifecycle,created_at_ms,updated_at_ms)
     VALUES(?, 'session', 'org_home', 'spc_home', ?, ?, ?, 'private', ?, 1, 1)`,
    id, shared.id, person, person, lifecycle,
  ));
  const grant = (resourceId: string, person: string) => security!.control.transaction(() => security!.control.run(
    `INSERT INTO resource_grants(resource_id,principal_id,access,granted_by,created_at_ms,updated_at_ms)
     VALUES(?, ?, 'view', 'usr_owner', 1, 1)`,
    resourceId, person,
  ));
  insert("chat-own", "usr_owner", "active");
  assert.equal((await entry()).othersHere, undefined, "the reader's own chats don't count");
  grant("chat-own", "usr_member");
  assert.equal((await entry()).othersHere, undefined, "one chat given to someone doesn't put them in the project");
  insert("chat-gone", "usr_member", "deleted");
  assert.equal((await entry()).othersHere, undefined, "a deleted chat is nobody's presence");
  insert("chat-member", "usr_member", "active");
  assert.equal((await entry()).othersHere, true);
  const member = canonicalProjectService(ctx("usr_member"), registry);
  assert.equal((await member.listForShell!()).find((project) => project.id === shared.id)?.othersHere, true, "for them, the owner is");
});

test("a project given to someone by name has them in it", async (t) => {
  const { registry, ctx, security } = fixture(t);
  const owner = canonicalProjectService(ctx("usr_owner", "owner"), registry);
  const shared = await owner.create(join(mkdtempSync(join(tmpdir(), "polyth-here-")), "given"), "Given");
  security!.control.transaction(() => security!.control.run(
    `INSERT INTO resource_grants(resource_id,principal_id,access,granted_by,created_at_ms,updated_at_ms)
     VALUES(?, 'usr_viewer', 'view', 'usr_owner', 1, 1)`,
    shared.id,
  ));
  assert.equal((await owner.listForShell!()).find((project) => project.id === shared.id)?.othersHere, true);
});

test("a room's appearance follows its project, and it survives the project as a private project", async (t) => {
  const { registry, ctx } = fixture(t);
  const owner = canonicalProjectService(ctx("usr_owner", "owner"), registry);
  const member = canonicalProjectService(ctx("usr_member"), registry);
  const shared = await owner.create(join(mkdtempSync(join(tmpdir(), "polyth-room-")), "wellness"), "Wellness");
  const room = await member.ensurePrivateRoom!(shared.id);
  await owner.update!(shared.id, { name: "Family health", color: "#123456" });
  const renamed = await member.get(room.id);
  assert.equal(renamed?.name, "Family health");
  assert.equal(renamed?.color, "#123456");
  await assert.rejects(member.update!(room.id, { name: "Mine" }), (error: { code?: string }) => error.code === "conflict");

  await owner.remove(shared.id);
  const detached = (await member.list()).find((project) => project.id === room.id);
  assert.ok(detached, "its owner now sees it as a project");
  assert.equal(detached?.parentProjectId, undefined);
  assert.equal(detached?.detachedFromProjectId, shared.id);
  assert.equal(detached?.name, "Family health");
  assert.ok(!(await owner.list()).some((project) => project.id === room.id), "still private");
});

test("an account limited to a project keeps its room there and has none elsewhere", async (t) => {
  const { registry, ctx } = fixture(t);
  const owner = canonicalProjectService(ctx("usr_owner", "owner"), registry);
  const allowed = await owner.create(join(mkdtempSync(join(tmpdir(), "polyth-room-")), "allowed"), "Allowed");
  const other = await owner.create(join(mkdtempSync(join(tmpdir(), "polyth-room-")), "other"), "Other");
  const limited = limitedProjectsForActor(ctx("usr_member"), canonicalProjectService(ctx("usr_member"), registry), () => ({ projects: [allowed.id] }) as never);
  const room = await limited.ensurePrivateRoom!(allowed.id);
  assert.equal(room.parentProjectId, allowed.id);
  await assert.rejects(limited.ensurePrivateRoom!(other.id), (error: { code?: string }) => error.code === "not-found");
});
