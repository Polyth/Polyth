import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import type { Project, ProjectService, SessionProjection, SessionService, SpaceContext, SpaceStorage } from "@polyth/contracts";
import type { SkillFolderDto } from "@polyth/contracts/capability-installations";
import { createCommandService } from "../src/index.ts";
import { createSkillFolders } from "../src/skillFolders.ts";
import { skillRoutes } from "../src/serverEntry.ts";
import { createSkillService } from "../src/skills.ts";

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
const code = (error: unknown) => (error as { code?: string }).code;
const reason = (error: unknown) => (error as { reason?: string }).reason;

const skillText = (name: string, body = `Instructions for ${name}.`, description = `What ${name} does.`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
const write = (root: string, files: Record<string, string>): void => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body);
  }
};

/** Three projects of one Space, a private room of the first, one on another
 * computer, and a chat of the first in a checkout of its own. */
function makeRig(options: { sealed?: string } = {}) {
  const base = mkdtempSync(join(tmpdir(), "polyth-skill-folders-"));
  roots.push(base);
  const storageDir = join(base, "space");
  const space: SpaceContext = { spaceId: "s1", spaceSlug: "s1", userId: "u1", role: "owner", deployment: "server-trusted", storageDir };
  const storage = (candidate: SpaceContext): SpaceStorage => ({
    root: candidate.storageDir,
    packageDir(id) {
      const target = join(candidate.storageDir, "packages", id);
      mkdirSync(target, { recursive: true });
      return target;
    },
    path: (path) => resolve(candidate.storageDir, path),
  });
  const project = (id: string, name: string, extra: Partial<Project> = {}): Project => {
    const path = join(base, id);
    if (!extra.remote) mkdirSync(path, { recursive: true });
    return { id, name, path, spaceId: "s1", createdAt: 1, ...extra };
  };
  const listed = [
    project("web", "Web"),
    project("api", "API"),
    project("box", "Box", { remote: { kind: "ssh", connectionId: "c1" } }),
  ];
  const hidden = [
    project("room", "Only me", { parentProjectId: "web" }),
    project("people", "People", { people: true }),
  ];
  const projects = {
    list: async () => listed,
    get: async (id: string) => [...listed, ...hidden].find((row) => row.id === id),
  } as unknown as ProjectService;
  const worktree = join(base, "worktree");
  mkdirSync(worktree);
  const chat = { id: "chat", projectId: "web", worktreePath: worktree, worktreeState: "ready" } as SessionProjection;
  const sessions = {
    snapshot: async (id: string) => {
      if (id !== chat.id) throw Object.assign(new Error("session not found"), { code: "not-found" });
      return chat;
    },
  } as unknown as SessionService;

  let changes = 0;
  const skills = createSkillService({
    storage,
    projects: () => projects,
    allowUserSkills: () => false,
    legacy: createCommandService({ personalDir: () => undefined }),
    onChanged: async () => { changes++; },
  });
  const folders = createSkillFolders({
    skills,
    workspace: () => ({ projects, sessions }),
    sealed: () => options.sealed ? [join(base, options.sealed)] : [],
  });
  const at = (id: string) => join(base, id);
  return {
    base, space, skills, folders, listed, chat, worktree, at,
    changes: () => changes,
    file: join(storageDir, "packages", "commands", "skills.json"),
    bundles: join(storageDir, "packages", "commands", "skill-bundles"),
    member: { ...space, userId: "u2", role: "member" } as SpaceContext,
    viewer: { ...space, userId: "u3", role: "viewer" } as SpaceContext,
  };
}
const deploy = { projectId: "web", path: ".claude/skills/deploy/SKILL.md" };
/** Where the skill is, one word per place. */
const places = (skill: SkillFolderDto | null) => ({
  ...(skill?.space ? { all: skill.space.state } : {}),
  ...Object.fromEntries((skill?.projects ?? []).filter((row) => row.copy).map((row) => [row.id, row.copy!.state])),
});

test("any file of a skill's folder names the skill, and no other file does", async () => {
  const rig = makeRig();
  write(rig.at("web"), {
    ".claude/skills/deploy/SKILL.md": skillText("deploy"),
    ".claude/skills/deploy/references/hosts.md": "hosts",
    ".claude/skills/README.md": "about",
    "src/index.ts": "code",
  });
  const skill = await rig.folders.read(rig.space, deploy);
  assert.deepEqual(skill, {
    folder: ".claude/skills/deploy",
    name: "deploy",
    title: "Deploy",
    projects: [{ id: "web", name: "Web" }, { id: "api", name: "API" }, { id: "box", name: "Box" }],
    access: { project: true, space: true },
  });
  const reference = await rig.folders.read(rig.space, { projectId: "web", path: ".claude/skills/deploy/references/hosts.md" });
  assert.deepEqual(reference, skill);
  for (const path of [".claude/skills/README.md", "src/index.ts", ".claude/skills/deploy/gone.md", join(rig.at("web"), deploy.path), "../web/.claude/skills/deploy/SKILL.md/.."]) {
    assert.equal(await rig.folders.read(rig.space, { projectId: "web", path }), null, path);
  }
  await assert.rejects(rig.folders.read(rig.space, { ...deploy, projectId: "elsewhere" }), (error) => code(error) === "not-found");
});

test("nothing outside the checkout is read, and a linked folder is the folder it leads to", async () => {
  const rig = makeRig();
  write(rig.base, { "outside/SKILL.md": skillText("outside"), "SKILL.md": skillText("above") });
  write(rig.at("web"), { ".agents/skills/deploy/SKILL.md": skillText("deploy"), "notes/a.md": "a" });
  mkdirSync(join(rig.at("web"), ".claude"));
  symlinkSync(join("..", ".agents", "skills"), join(rig.at("web"), ".claude", "skills"));
  symlinkSync(join(rig.base, "outside"), join(rig.at("web"), "escape"));
  symlinkSync(join(rig.base, "outside", "SKILL.md"), join(rig.at("web"), "notes", "SKILL.md"));

  assert.equal(await rig.folders.read(rig.space, { projectId: "web", path: "escape/SKILL.md" }), null);
  assert.equal(await rig.folders.read(rig.space, { projectId: "web", path: "../outside/SKILL.md" }), null);
  // Neither the folder above the project nor a link in place of the main file makes a skill.
  assert.equal(await rig.folders.read(rig.space, { projectId: "web", path: "notes/a.md" }), null);

  await rig.folders.change(rig.space, { ...deploy, add: ["web"] });
  const real = await rig.folders.read(rig.space, { projectId: "web", path: ".agents/skills/deploy/SKILL.md" });
  assert.equal(real!.folder, ".agents/skills/deploy");
  assert.deepEqual(places(real), { web: "current" });
});

test("the server's own data stays out of a project that contains it", async () => {
  const rig = makeRig({ sealed: "web/data" });
  write(rig.at("web"), {
    "SKILL.md": skillText("whole-project"),
    "scripts/run.sh": "run",
    "data/secret.json": "secret",
    "data/skills/inner/SKILL.md": skillText("inner"),
  });
  assert.equal(await rig.folders.read(rig.space, { projectId: "web", path: "data/skills/inner/SKILL.md" }), null);
  await rig.folders.change(rig.space, { projectId: "web", path: "SKILL.md", add: ["web"] });
  const [copy] = rig.skills.listCopies(rig.space);
  const dir = rig.skills.bundleDir(rig.space, copy!)!;
  assert.deepEqual(readdirSync(dir).sort(), ["SKILL.md", "scripts"]);

  // A project inside that folder is an ordinary project.
  const inside = makeRig({ sealed: "." });
  write(inside.at("web"), { "skills/deploy/SKILL.md": skillText("deploy") });
  assert.equal((await inside.folders.read(inside.space, { projectId: "web", path: "skills/deploy/SKILL.md" }))?.name, "deploy");
});

test("a skill goes to chosen projects, to all of them, and back out", async () => {
  const rig = makeRig();
  write(rig.at("web"), { [deploy.path]: skillText("deploy"), ".claude/skills/deploy/scripts/ship.sh": "ship" });
  assert.deepEqual(places(await rig.folders.change(rig.space, { ...deploy, add: ["web", "api"] })), { web: "current", api: "current" });
  assert.equal(rig.changes(), 1);
  // One harness choice, made on one copy, survives every move that follows.
  await rig.skills.setReach(rig.space, "project", "deploy", { default: "none" }, "web");

  assert.deepEqual(places(await rig.folders.change(rig.space, { ...deploy, space: true })), { all: "current" });
  const [everywhere] = rig.skills.listCopies(rig.space);
  assert.deepEqual([everywhere!.scope, everywhere!.reach, everywhere!.bundle?.files], ["space", { default: "none" }, 2]);
  // Narrowing keeps the skill in the projects that are named.
  assert.deepEqual(places(await rig.folders.change(rig.space, { ...deploy, space: false, add: ["api"] })), { api: "current" });
  assert.deepEqual(rig.skills.listCopies(rig.space).map((copy) => copy.reach), [{ default: "none" }]);

  assert.deepEqual(places(await rig.folders.change(rig.space, { ...deploy, remove: ["api"] })), {});
  assert.deepEqual(readdirSync(rig.bundles), []);
  // The project's own files are as they were.
  assert.equal(readFileSync(join(rig.at("web"), deploy.path), "utf8"), skillText("deploy"));
  // Asking again for what is already so changes nothing.
  const before = rig.changes();
  await rig.folders.change(rig.space, { ...deploy, remove: ["api"], space: false });
  assert.equal(rig.changes(), before);
});

test("a copy goes stale with its folder and takes the change only where it was taken from", async () => {
  const rig = makeRig();
  write(rig.at("web"), { [deploy.path]: skillText("deploy") });
  write(rig.at("api"), { "skills/deploy/SKILL.md": skillText("deploy", "The API's own way.") });
  await rig.folders.change(rig.space, { ...deploy, add: ["web"] });
  await rig.folders.change(rig.space, { projectId: "api", path: "skills/deploy/SKILL.md", add: ["api"] });
  assert.deepEqual(places(await rig.folders.read(rig.space, deploy)), { web: "current", api: "other" });

  write(rig.at("web"), { [deploy.path]: skillText("deploy", "Now in two steps.") });
  assert.deepEqual(places(await rig.folders.read(rig.space, deploy)), { web: "outdated", api: "other" });
  assert.deepEqual(places(await rig.folders.change(rig.space, { ...deploy, refresh: true })), { web: "current", api: "other" });
  const text = (projectId: string) => rig.skills.listCopies(rig.space).find((copy) => copy.projectId === projectId)!.instructions;
  assert.equal(text("web"), "Now in two steps.");
  assert.equal(text("api"), "The API's own way.");

  // Another skill under the name goes only on request, and then nothing half-happens.
  await assert.rejects(rig.folders.change(rig.space, { ...deploy, add: ["api"], space: true }), (error) => reason(error) === "name-taken");
  assert.deepEqual(places(await rig.folders.read(rig.space, deploy)), { web: "current", api: "other" });
  assert.deepEqual(places(await rig.folders.change(rig.space, { ...deploy, add: ["api"], replace: true })), { web: "current", api: "current" });
});

test("a renamed skill keeps one copy, under its new name", async () => {
  const rig = makeRig();
  write(rig.at("web"), { [deploy.path]: skillText("deploy") });
  await rig.folders.change(rig.space, { ...deploy, add: ["web"] });
  write(rig.at("web"), { [deploy.path]: skillText("ship", "Instructions for deploy.") });
  const renamed = await rig.folders.read(rig.space, deploy);
  assert.deepEqual([renamed!.name, places(renamed)], ["ship", { web: "outdated" }]);
  assert.equal(renamed!.projects[0]!.copy!.name, "deploy", "the copy is still found under the old one");
  const { projects } = await rig.folders.change(rig.space, { ...deploy, refresh: true });
  assert.deepEqual(projects[0]!.copy, { state: "current" });
  assert.deepEqual(rig.skills.listCopies(rig.space).map((copy) => copy.name), ["ship"]);
});

test("a copy edited in Polyth, or with harness choices of its own, says so", async () => {
  const rig = makeRig();
  write(rig.at("web"), { [deploy.path]: skillText("deploy") });
  await rig.folders.change(rig.space, { ...deploy, add: ["web", "api"] });
  await rig.skills.save(rig.space, "project", { name: "deploy", description: "Mine", instructions: "Mine", expectedRevision: 1 }, "web");
  await rig.skills.setReach(rig.space, "project", "deploy", { default: "none" }, "api");
  const { projects } = (await rig.folders.read(rig.space, deploy))!;
  assert.deepEqual(projects.map((row) => row.copy), [{ state: "current", edited: true }, { state: "current", tuned: true }, undefined]);
});

test("a chat's own checkout is the source while it is there, then the project's", async () => {
  const rig = makeRig();
  write(rig.at("web"), { [deploy.path]: skillText("deploy") });
  write(rig.worktree, { [deploy.path]: skillText("deploy", "Better.") });
  await rig.folders.change(rig.space, { ...deploy, sessionId: "chat", space: true });
  const copy = () => rig.skills.listCopies(rig.space)[0]!;
  assert.equal(copy().instructions, "Better.");
  // The same skill, seen from the project: its copy is another version.
  assert.deepEqual(places(await rig.folders.read(rig.space, deploy)), { all: "outdated" });
  assert.equal(await rig.folders.changed(rig.space, copy()), false);
  write(rig.worktree, { [deploy.path]: skillText("deploy", "Best.") });
  assert.equal(await rig.folders.changed(rig.space, copy()), true);
  assert.equal((await rig.folders.update(rig.space, copy())).instructions, "Best.");

  // Merged, and the checkout removed.
  write(rig.at("web"), { [deploy.path]: skillText("deploy", "Best.") });
  rmSync(rig.worktree, { recursive: true });
  assert.equal(await rig.folders.changed(rig.space, copy()), false);
  write(rig.at("web"), { [deploy.path]: skillText("deploy", "Later.") });
  assert.equal(await rig.folders.changed(rig.space, copy()), true);
  // Which chat it was is the server's business.
  assert.equal(JSON.stringify(await rig.skills.list(rig.space)).includes("chat"), false);
  await assert.rejects(rig.folders.read(rig.space, { projectId: "api", path: "a/SKILL.md", sessionId: "chat" }), (error) => code(error) === "not-found");
});

test("a skill that cannot be installed says why, and can still be taken out", async () => {
  const rig = makeRig();
  const problem = async (files: Record<string, string>, path = "skills/x/SKILL.md") => {
    write(rig.at("web"), files);
    return (await rig.folders.read(rig.space, { projectId: "web", path }))?.problem;
  };
  assert.equal(await problem({ "skills/x/SKILL.md": "Just text." }), "no-description");
  assert.equal(await problem({ "skills/x/SKILL.md": "---\ndescription: D\n---\n" }), "no-instructions");
  assert.equal(await problem({ "skills/Ж/SKILL.md": "---\ndescription: D\n---\nBody" }, "skills/Ж/SKILL.md"), "name");
  assert.equal(await problem({ "skills/x/SKILL.md": skillText("x", "y".repeat(300_000)) }), "too-large");
  assert.equal((await rig.folders.read(rig.space, { projectId: "box", path: ".claude/skills/far/SKILL.md" }))?.problem, "remote");
  assert.equal(await rig.folders.read(rig.space, { projectId: "box", path: ".claude/skills/far/notes.md" }), null);
  assert.equal((await problem({ "skills/x/SKILL.md": skillText("x", "a​b") })), undefined);
  assert.equal((await rig.folders.read(rig.space, { projectId: "web", path: "skills/x/SKILL.md" }))?.hiddenText, true);

  write(rig.at("web"), { [deploy.path]: skillText("deploy") });
  await rig.folders.change(rig.space, { ...deploy, add: ["web"] });
  write(rig.at("web"), { [deploy.path]: "Just text." });
  await assert.rejects(rig.folders.change(rig.space, { ...deploy, add: ["api"] }), (error) => reason(error) === "no-description");
  assert.deepEqual(places(await rig.folders.change(rig.space, { ...deploy, remove: ["web"] })), {});
});

test("roles and other people's projects hold on every place of a change", async () => {
  const rig = makeRig();
  write(rig.at("web"), { [deploy.path]: skillText("deploy") });
  assert.deepEqual((await rig.folders.read(rig.member, deploy))!.access, { project: true, space: false });
  await assert.rejects(rig.folders.change(rig.member, { ...deploy, add: ["web"], space: true }), (error) => code(error) === "forbidden");
  await assert.rejects(rig.folders.change(rig.viewer, { ...deploy, add: ["web"] }), (error) => code(error) === "forbidden");
  await assert.rejects(rig.folders.change(rig.member, { ...deploy, add: ["web", "elsewhere"] }), (error) => code(error) === "not-found");
  assert.equal(existsSync(rig.file), false);

  await rig.folders.change(rig.space, { ...deploy, space: true });
  write(rig.at("web"), { [deploy.path]: skillText("deploy", "New.") });
  // A member refreshes what they may write and leaves the shared copy.
  await rig.folders.change(rig.member, { ...deploy, refresh: true });
  assert.deepEqual(places(await rig.folders.read(rig.member, deploy)), { all: "outdated" });

  // Someone who cannot open the source project gets the skill, not where it is from.
  const origin = async () => (await rig.skills.list(rig.space)).find((skill) => skill.name === "deploy")!.origin;
  assert.equal((await origin())?.kind, "project");
  rig.listed.splice(0, 1);
  assert.equal(await origin(), undefined);
});

test("a private room is offered to its own files only, and the people room to none", async () => {
  const rig = makeRig();
  write(rig.at("room"), { "skills/a/SKILL.md": skillText("a") });
  write(rig.at("people"), { "skills/a/SKILL.md": skillText("a") });
  const ids = async (projectId: string) =>
    (await rig.folders.read(rig.space, { projectId, path: "skills/a/SKILL.md" }))!.projects.map((row) => row.id);
  assert.deepEqual(await ids("room"), ["room", "web", "api", "box"]);
  assert.deepEqual(await ids("people"), ["web", "api", "box"]);
});

test("a Polyth from before folder skills still reads the file they are kept in", async () => {
  const rig = makeRig();
  write(rig.at("web"), { [deploy.path]: skillText("deploy") });
  await rig.folders.change(rig.space, { ...deploy, add: ["web"] });
  const [record] = (JSON.parse(readFileSync(rig.file, "utf8")) as { skills: Array<Record<string, unknown>> }).skills;
  // It refuses the whole file over an origin of a kind it does not know.
  assert.equal(record!.origin, undefined);
  assert.deepEqual(rig.skills.listCopies(rig.space)[0]!.origin?.kind, "project");
});

test("the routes check what they are given and answer null for an ordinary file", async () => {
  const rig = makeRig();
  write(rig.at("web"), { [deploy.path]: skillText("deploy"), "a.md": "a" });
  const call = async (method: string, input: Record<string, unknown>) => {
    let answer: { status: number; body: unknown } | undefined;
    const url = new URL("http://polyth/api/skills/folder");
    if (method === "GET") for (const [key, value] of Object.entries(input)) url.searchParams.set(key, String(value));
    const handled = await skillRoutes({
      catalog: {} as never, library: {} as never, folders: rig.folders, space: rig.space, visible: () => true,
    })({ path: url.pathname, method, url, body: async () => input, json: (status: number, body: unknown) => { answer = { status, body }; } } as never);
    assert.equal(handled, true);
    return answer as { status: number; body: { skill: SkillFolderDto | null } };
  };
  assert.deepEqual((await call("GET", { projectId: "web", path: "a.md" })).body, { skill: null });
  assert.equal((await call("GET", { ...deploy })).body.skill?.name, "deploy");
  assert.deepEqual(places((await call("POST", { ...deploy, add: ["api"] })).body.skill), { api: "current" });
  for (const bad of [{ add: "api" }, { remove: [1] }, { space: "yes" }]) {
    await assert.rejects(call("POST", { ...deploy, ...bad }), (error) => code(error) === "invalid-input");
  }
  await assert.rejects(call("GET", { projectId: "web" }), (error) => code(error) === "invalid-input");
});
