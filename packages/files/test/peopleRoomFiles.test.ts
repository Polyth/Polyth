// The people room's folder holds what every private chat there attached. Real
// identity, project registry, sessions and sharing over the real files routes:
// a chat's people see and add their attachment; nobody lists, searches or
// changes the folder, and nobody outside the chat reaches a file through it.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Project, RouteRequest, SpaceContext } from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { createStore } from "@polyth/session";
import { createCanonicalSecurity } from "../../server/src/canonicalSecurity.ts";
import { createPeopleRoomFiles } from "../../server/src/peopleRoomFiles.ts";
import { createProjectService } from "../../server/src/projects.ts";
import { bindCanonicalSecurity } from "../../server/src/runtimeSecurity.ts";
import { createSessionService } from "../../server/src/sessions.ts";
import { createSessionSharingService } from "../../server/src/sessionSharing.ts";
import { createSpaceGuard, createSpaceServices } from "../../server/src/spaceScope.ts";
import { createFileService } from "../src/index.ts";
import { workspaceRoutes } from "../src/serverEntry.ts";
import { sessionArtifactsRoute } from "../src/sessionArtifacts.ts";

const PEOPLE = [
  ["usr_ann", "owner", "spc_home"],
  ["usr_bea", "member", "spc_home"],
  ["usr_eve", "member", "spc_home"],
  ["usr_cara", "member", "spc_home"],
  ["usr_dan", "admin", "spc_home"],
  ["usr_outsider", "owner", "spc_work"],
] as const;
type UserId = (typeof PEOPLE)[number][0];

function harness(t: test.TestContext, options: { withoutRoomService?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "polyth-people-files-"));
  const security = createCanonicalSecurity({ dataDir: root, origin: "http://127.0.0.1:4400", localOnly: true, now: () => 1_000 });
  security.control.transaction(() => {
    security.control.run("INSERT INTO organizations(id,name,slug) VALUES('org_home','Home','home')");
    for (const space of ["spc_home", "spc_work"]) {
      security.control.run("INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES(?,'org_home',?,?,'shared',1,1)", space, space, space);
      mkdirSync(join(root, "spaces", space), { recursive: true });
    }
    for (const [id, role, space] of PEOPLE) {
      security.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
      security.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, id);
      security.control.run("INSERT INTO organization_memberships(org_id,user_id,role) VALUES('org_home',?,?)", id, id === "usr_ann" ? "owner" : "member");
      security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES(?,?,?,1)", space, id, role);
    }
  });
  const binding = bindCanonicalSecurity(security);
  mkdirSync(join(root, "data"));
  const registry = createProjectService(join(root, "data"));
  const store = createStore(join(root, "sessions.db"));
  t.after(async () => {
    await store.close();
    binding.dispose();
    security.close();
    rmSync(root, { recursive: true, force: true });
  });
  const refuse = async (): Promise<never> => { throw new Error("runtime acquired for a conversation"); };
  const base = createSessionService({
    store,
    projects: registry,
    peopleRoomFolder: (spaceId) => registry.peopleRoomFolder(spaceId),
    permissions: { evaluate: () => "ask", addRule: () => {}, rules: () => [] } as unknown as PermissionService,
    runtimes: { forSession: refuse, forProject: refuse },
    broadcast: { event: () => {}, projection: () => {} },
    queue: store,
    org: store,
    notify: { personMessage: () => {} } as never,
  });
  const sharing = createSessionSharingService({
    projection: (sessionId) => store.projection(sessionId),
    isPrivateRoom: (projectId) => registry.parentOfRoom(projectId) !== undefined,
  });
  const facade = createSpaceServices({
    registry,
    sessions: () => base,
    guard: createSpaceGuard({
      spaceOfSession: (sessionId) => security.resources.resource(sessionId)?.spaceId,
      spaceOfProject: (id) => registry.spaceOfProject(id),
    }),
    sharing: () => sharing,
  });
  const ctx = (userId: UserId): SpaceContext => {
    const [, role, spaceId] = PEOPLE.find(([id]) => id === userId)!;
    return { spaceId, spaceSlug: spaceId, userId, role, deployment: "local-trusted", storageDir: join(root, "spaces", spaceId) };
  };
  const chat = async (from: UserId, to: UserId, input: Record<string, unknown> = {}) => (await facade(ctx(from)).sessions.createConversation!(
    { participants: [to], text: "hello", direct: true, ...input } as never, { author: { userId: from, name: from } },
  )).id;
  // Sealed as in the host: no view of a folder around Space storage enters it.
  const files = createFileService({ sealedRoots: () => [join(root, "spaces")] });
  const roomFiles = createPeopleRoomFiles({ registry, forSpace: (space) => facade(space) });
  const routes = workspaceRoutes({
    // As in the host: package routes get the unscoped services, and the room
    // only through the core's `people-room.files` service.
    projects: registry,
    sessions: base,
    files,
    ...(options.withoutRoomService ? {} : { peopleRoomFiles: () => roomFiles }),
  });
  const call = async (userId: UserId, name: string, input: Record<string, string>) => {
    const post = ["write", "upload", "upload-part", "upload-local", "mkdir", "delete", "rename"].includes(name);
    const path = `/api/files/${name}`;
    let answer: { status: number; value: unknown } | undefined;
    await routes({
      path,
      method: post ? "POST" : "GET",
      url: new URL(`http://x${path}${post ? "" : `?${new URLSearchParams(input)}`}`),
      body: async () => input,
      json: (status: number, value: unknown) => { answer = { status, value }; },
      req: { headers: {} },
      res: {
        writeHead: (status: number) => { answer = { status, value: undefined }; },
        end: (data?: Buffer) => { answer!.value = data?.toString(); },
      },
      space: ctx(userId),
      ingress: { kind: "public-http", loopback: true, proxied: false },
      principal: { kind: "local-user", trustedLoopback: true },
    } as unknown as RouteRequest);
    return answer!;
  };
  const artifactRoute = sessionArtifactsRoute({ forSpace: (space) => facade(space), store, filesFor: async () => files });
  const artifacts = async (userId: UserId, projectId: string, sessionId: string) => {
    let value: unknown;
    await artifactRoute({
      path: "/api/files/session-artifacts", method: "GET", space: ctx(userId),
      url: new URL(`http://x/api/files/session-artifacts?${new URLSearchParams({ projectId, sessionId })}`),
      json: (_status: number, body: unknown) => { value = body; },
    } as unknown as RouteRequest);
    return value;
  };
  return {
    root, registry, files, chat, call, artifacts,
    /** Where the room's files really are; only the core is told. */
    get roomFolder() { return registry.peopleRoomFolder("spc_home")!; },
  };
}

const bytes = (text: string) => Buffer.from(text).toString("base64");
const NAME = "6f1c2d3e-secret.txt";
/** Where chat `chat` keeps the file uploaded as `name`. */
const inChat = (chat: string, name = NAME) => `_inbox/${chat}/${name}`;

test("only a chat's people reach its attachment; nobody reaches the room folder", async (t) => {
  const h = harness(t);
  const ab = await h.chat("usr_bea", "usr_eve");
  const cara = await h.chat("usr_cara", "usr_ann");
  const room: Project = h.registry.peopleProject("spc_home")!;
  const FILE = inChat(ab);
  const at = { projectId: room.id, sessionId: ab, path: FILE };

  // The upload names only the file; the answer carries the chat's own path.
  assert.deepEqual(await h.call("usr_bea", "upload", { ...at, path: `_inbox/${NAME}`, base64: bytes("only us") }),
    { status: 200, value: { ok: true, path: FILE } });
  for (const person of ["usr_bea", "usr_eve"] as const) {
    assert.deepEqual(await h.call(person, "raw", at), { status: 200, value: "only us" });
    assert.equal(((await h.call(person, "stat", at)).value as { size: number }).size, 7);
  }
  const big = { ...at, path: inChat(ab, "77aa-big.txt") };
  for (const [offset, text, done] of [[0, "ab", false], [2, "cd", true]] as const) {
    const part = await h.call("usr_eve", "upload-part", { ...big, offset: String(offset), total: "4", base64: bytes(text) });
    assert.equal((part.value as { done: boolean }).done, done);
  }

  const missing = { code: "not-found", message: "unknown project" };
  /** Everything in the room's folder, to show that no route changed it. */
  const stored = (): string[] => readdirSync(h.roomFolder, { recursive: true, encoding: "utf8" }).sort()
    .map((name) => {
      const entry = join(h.roomFolder, name);
      return statSync(entry).isFile() ? `${name}=${readFileSync(entry, "utf8")}` : name;
    });
  const before = stored();
  assert.equal(room.path, join(dirname(h.roomFolder), ".people-room", "no-workspace"));
  assert.deepEqual(readdirSync(dirname(room.path)), ["no-workspace"]);
  assert.notEqual(dirname(room.path), h.roomFolder);
  assert.deepEqual(readdirSync(h.roomFolder), ["_inbox"], "only what chats put there");
  const ordinary: Array<[string, Record<string, string>]> = [
    ["tree", {}], ["list", {}], ["archive", {}], ["archive", { check: "1" }],
    ["search", { q: "secret" }], ["search-content", { q: "only" }], ["read", { path: FILE }], ["read", { path: "" }],
    ["write", { path: FILE, content: "x" }], ["write", { path: "", content: "x" }], ["mkdir", { path: "_inbox/sub" }],
    ["delete", { path: FILE }], ["delete", { path: "" }], ["delete", { path: "_inbox" }],
    ["rename", { from: FILE, to: "_inbox/moved.txt" }], ["rename", { from: "", to: "moved" }],
  ];
  const refusals: Array<[string, Record<string, string>]> = [
    ["stat", { path: "" }], ["stat", { path: "_inbox" }], ["raw", { path: `_inbox/../${FILE}` }],
    ["upload", { path: "notes.txt", base64: bytes("x") }],
    ["upload", { path: "_inbox/.gitignore", base64: "" }], ["upload", { path: "_inbox/a/b.txt", base64: bytes("x") }],
  ];
  const outsideTheChat: Array<[string, Record<string, string>]> = [
    ["raw", { path: FILE }], ["stat", { path: FILE }], ["stat", { path: FILE, optional: "true" }],
    ["raw", { path: FILE, sessionId: ab }], ["stat", { path: FILE, sessionId: ab }],
    ["upload", { path: "_inbox/mine.txt", sessionId: ab, base64: bytes("x") }],
    ["upload-part", { path: "_inbox/mine.txt", sessionId: ab, offset: "0", total: "1", base64: bytes("x") }],
  ];
  // The two people of the chat get no more of the folder than anyone else.
  for (const person of ["usr_bea", "usr_cara", "usr_dan", "usr_ann", "usr_outsider"] as const) {
    for (const sessionId of ["", person === "usr_cara" || person === "usr_ann" ? cara : ab]) {
      for (const [name, input] of refusals) {
        await assert.rejects(h.call(person, name, { projectId: room.id, sessionId, ...input }), (error: { code?: string }) => {
          assert.ok(error.code === "not-found" || (person === "usr_outsider" && error.code === "invalid-input"), `${person} ${name}: ${error.code}`);
          return true;
        }, `${person} ${name} ${JSON.stringify(input)}`);
      }
      // Every other file route sees a project whose path is a file: it refuses,
      // or answers with nothing of the room.
      for (const [name, input] of ordinary) {
        const answer = await h.call(person, name, { projectId: room.id, sessionId, ...input }).catch(() => undefined);
        const text = JSON.stringify(answer ?? null);
        assert.ok(!answer || answer.status >= 400 || (!text.includes(NAME) && !text.includes("only us")),
          `${person} ${name} ${JSON.stringify(input)}: ${text}`);
      }
    }
  }
  for (const person of ["usr_cara", "usr_dan", "usr_ann", "usr_outsider"] as const) {
    for (const [name, input] of outsideTheChat) {
      await assert.rejects(h.call(person, name, { projectId: room.id, ...input }), missing, `${person} ${name} ${JSON.stringify(input)}`);
    }
  }
  // Another Space's answer for the room is the answer for no project at all.
  await assert.rejects(h.call("usr_outsider", "raw", { projectId: "prj_missing", path: FILE }), missing);
  // An upload there only adds a file, and a path on the server's disk never does.
  await assert.rejects(h.call("usr_eve", "upload", { ...at, path: `_inbox/${NAME}`, base64: bytes("changed") }), { code: "conflict" });
  await assert.rejects(h.call("usr_eve", "upload", { ...at, base64: bytes("changed") }), { code: "conflict" });
  await assert.rejects(h.call("usr_eve", "upload-part", { ...at, offset: "0", total: "1", base64: bytes("x") }), { code: "conflict" });
  await assert.rejects(h.call("usr_ann", "upload-local", { ...at, source: "/etc/hostname", size: "1" }));
  assert.equal(readFileSync(join(h.roomFolder, FILE), "utf8"), "only us");

  // Context collectors (handoff's "Selected files") read a project's files
  // through this service at the project's path; for the room that path is a
  // file, so nothing under the room's folder is read.
  const roomProject = await h.registry.get(room.id);
  const collected = roomProject ? await h.files.read(roomProject.path, FILE).catch(() => undefined) : undefined;
  assert.doesNotMatch(JSON.stringify(collected ?? null), /only us/);
  assert.deepEqual(stored(), before, "no route changed the room's folder");
  assert.deepEqual(readdirSync(dirname(room.path)), ["no-workspace"]);
  assert.equal(statSync(room.path).size, 0);
});

test("without the host's service the room has no attachments, and nothing else opens it", async (t) => {
  const h = harness(t, { withoutRoomService: true });
  const ab = await h.chat("usr_bea", "usr_eve");
  const room = h.registry.peopleProject("spc_home")!;
  mkdirSync(join(h.roomFolder, "_inbox", ab), { recursive: true });
  writeFileSync(join(h.roomFolder, inChat(ab)), "only us");
  const at = { projectId: room.id, sessionId: ab, path: inChat(ab) };
  for (const [name, input] of [["raw", {}], ["stat", {}], ["upload", { base64: bytes("x") }],
    ["upload-part", { offset: "0", total: "1", base64: bytes("x") }]] as const) {
    await assert.rejects(h.call("usr_bea", name, { ...at, ...input }), { code: "not-found", message: "unknown project" }, name);
  }
  assert.equal(readFileSync(join(h.roomFolder, inChat(ab)), "utf8"), "only us");
});

/** What a refused call answers, without the path the caller itself named. */
const refusal = async (action: Promise<unknown>, path: string) => action.then(
  (value) => ({ resolved: value }),
  (error: { code?: string; message: string }) => ({ code: error.code, message: error.message.replace(path, "<path>") }),
);

test("an attachment belongs to one chat: no other chat of the room reaches it", async (t) => {
  const h = harness(t);
  // Bea and Eve talk directly; Cara has a group chat with Bea.
  const ab = await h.chat("usr_bea", "usr_eve");
  const group = await h.chat("usr_cara", "usr_bea", { direct: false, participants: ["usr_bea", "usr_ann"] });
  const own = await h.chat("usr_cara", "usr_dan");
  const room: Project = h.registry.peopleProject("spc_home")!;
  const upload = async (person: UserId, sessionId: string, text: string, name = NAME) => (await h.call(person, "upload", {
    projectId: room.id, sessionId, path: `_inbox/${name}`, base64: bytes(text),
  })).value as { path: string };
  const secret = (await upload("usr_bea", ab, "only us")).path;
  assert.equal(secret, inChat(ab));
  // The same name in another chat is another file.
  const theirs = (await upload("usr_cara", group, "group")).path;
  assert.equal(theirs, inChat(group));
  // The room's folder as it looked before chats had their own.
  writeFileSync(join(h.roomFolder, "_inbox", "old-flat.txt"), "flat");

  for (const person of ["usr_bea", "usr_eve"] as const) {
    const at = { projectId: room.id, sessionId: ab, path: secret };
    assert.deepEqual(await h.call(person, "raw", at), { status: 200, value: "only us" });
    assert.equal(((await h.call(person, "stat", at)).value as { size: number }).size, 7);
  }

  // Cara, the Space owner and an admin each name a chat they can open.
  for (const [person, chat] of [
    ["usr_cara", group], ["usr_cara", own], ["usr_ann", group], ["usr_dan", own], ["usr_bea", group],
  ] as const) {
    for (const name of ["raw", "stat"] as const) {
      const call = (path: string) => refusal(h.call(person, name, { projectId: room.id, sessionId: chat, path }), path);
      const absent = await call(`_inbox/${chat}/nothing-here.txt`);
      assert.deepEqual(absent, { code: "not-found", message: "File not found: <path>" }, `${person} ${name}`);
      for (const path of [
        secret, "_inbox/old-flat.txt", `_inbox/${ab}/nothing-here.txt`, `_inbox/${chat}/../${ab}/${NAME}`,
        `_inbox/${chat}/..\\${ab}\\${NAME}`, `_inbox//${ab}/${NAME}`, `_inbox/${ab}`, `_inbox/${chat}`,
        `_inbox/${chat.toUpperCase()}/${NAME}`, join(h.roomFolder, secret),
      ]) {
        assert.deepEqual(await call(path), absent, `${person} ${name} ${path}`);
      }
    }
    for (const path of [secret, "_inbox/old-flat.txt", `_inbox/${chat}/nothing-here.txt`]) {
      assert.deepEqual(
        await h.call(person, "stat", { projectId: room.id, sessionId: chat, path, optional: "true" }),
        { status: 200, value: null }, `${person} optional ${path}`,
      );
    }
  }
  // With no chat, or with a chat that is not theirs, there is no room at all.
  for (const person of ["usr_cara", "usr_ann", "usr_dan"] as const) {
    for (const sessionId of ["", ab]) {
      for (const name of ["raw", "stat"] as const) {
        await assert.rejects(
          h.call(person, name, { projectId: room.id, sessionId, path: secret }),
          { code: "not-found", message: "unknown project" }, `${person} ${name} ${sessionId}`,
        );
      }
      await assert.rejects(upload(person, sessionId, "intruder", "mine.txt"), { code: "not-found", message: "unknown project" });
      await assert.rejects(
        h.call(person, "upload-part", { projectId: room.id, sessionId, path: secret, offset: "0", total: "1", base64: bytes("x") }),
        { code: "not-found", message: "unknown project" },
      );
    }
    // Their own chat does not carry an upload into another chat's folder.
    await assert.rejects(
      h.call(person, "upload", { projectId: room.id, sessionId: person === "usr_dan" ? own : group, path: inChat(ab, "mine.txt"), base64: bytes("x") }),
      { code: "not-found", message: "unknown project" },
    );
    await assert.rejects(
      h.call(person, "upload-part", { projectId: room.id, sessionId: person === "usr_dan" ? own : group, path: secret, offset: "0", total: "1", base64: bytes("x") }),
      { code: "not-found", message: "unknown project" },
    );
  }
  assert.equal(existsSync(join(h.roomFolder, "_inbox", ab, "mine.txt")), false);
  assert.equal(readFileSync(join(h.roomFolder, secret), "utf8"), "only us");
});

test("an upload in the room never overwrites, however it is sent", async (t) => {
  const h = harness(t);
  const ab = await h.chat("usr_bea", "usr_eve");
  const room: Project = h.registry.peopleProject("spc_home")!;
  const at = { projectId: room.id, sessionId: ab, path: `_inbox/${NAME}` };
  const whole = (text: string) => h.call("usr_bea", "upload", { ...at, base64: bytes(text) });
  const part = (offset: number, total: number, text: string) =>
    h.call("usr_eve", "upload-part", { ...at, offset: String(offset), total: String(total), base64: bytes(text) });
  const content = () => readFileSync(join(h.roomFolder, inChat(ab)), "utf8");

  // Two at once under one name: one is stored, the other refused.
  const both = await Promise.allSettled([whole("first"), whole("second")]);
  assert.deepEqual(both.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  assert.match(content(), /^(first|second)$/);
  const kept = content();
  await assert.rejects(whole("third"), { code: "conflict" });
  await assert.rejects(part(0, 1, "x"), { code: "conflict" });
  assert.equal(content(), kept);
  rmSync(join(h.roomFolder, inChat(ab)));

  // Pieces in flight when a whole file takes the name do not replace it.
  assert.deepEqual((await part(0, 4, "ab")).value, { ok: true, size: 2, done: false, path: inChat(ab) });
  assert.equal((await whole("mine")).status, 200);
  await assert.rejects(part(2, 4, "cd"), { code: "conflict" });
  assert.equal(content(), "mine");
  rmSync(join(h.roomFolder, inChat(ab)));

  // A repeat of the piece that completed the file is still accepted.
  await part(0, 4, "ab");
  await part(2, 4, "cd");
  assert.deepEqual((await part(2, 4, "cd")).value, { ok: true, size: 4, done: true, path: inChat(ab) });
  assert.equal(content(), "abcd");
});

test("an ordinary project keeps its flat inbox", async (t) => {
  const h = harness(t);
  await h.chat("usr_bea", "usr_eve");
  const path = join(h.root, "repo");
  mkdirSync(path);
  const project = await h.registry.add(path, "repo");
  const at = { projectId: project.id, path: `_inbox/${NAME}` };
  assert.deepEqual(await h.call("usr_bea", "upload", { ...at, base64: bytes("plain") }), { status: 200, value: { ok: true } });
  assert.deepEqual(await h.call("usr_cara", "raw", at), { status: 200, value: "plain" });
  // Unchanged there: a repeated upload replaces, and a nested path is an ordinary path.
  await h.call("usr_bea", "upload", { ...at, base64: bytes("again") });
  assert.equal(readFileSync(join(path, "_inbox", NAME), "utf8"), "again");
  assert.deepEqual(
    (await h.call("usr_bea", "upload-part", { ...at, path: "_inbox/part.txt", offset: "0", total: "1", base64: bytes("x") })).value,
    { ok: true, size: 1, done: true },
  );
});

test("a chat's artifacts answer only its own people, and people's chats have none", async (t) => {
  const h = harness(t);
  const ab = await h.chat("usr_bea", "usr_eve");
  const room = h.registry.peopleProject("spc_home")!;
  assert.deepEqual(await h.artifacts("usr_bea", room.id, ab), { artifacts: [] });
  for (const person of ["usr_cara", "usr_dan", "usr_outsider"] as const) {
    await assert.rejects(h.artifacts(person, room.id, ab), (error: { code?: string }) => error.code === "not-found", person);
  }
});
