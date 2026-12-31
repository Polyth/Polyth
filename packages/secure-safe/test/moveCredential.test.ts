// Moving a credential between a person's own partition and the Space: who may,
// what travels, and what a failure leaves behind. Values are write-only, so
// the server moves them itself and never answers with one.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import type { RouteHandler, SecureSafeEntryDto, SecureSafeEntryView, SecureSafeService, SpaceContext } from "@polyth/contracts";
import { bindPackageServices, createServerServiceRegistry, SPACE_SECURE_SAFE, type PeopleHost, type ServerPackageHost } from "@polyth/plugins";
import { createSpaceStorage } from "@polyth/tenancy";
import { createSecureSafeService, managesSpaceVault, moveSecureSafeEntry } from "../src/index.ts";
import registerPackage, { type createSpaceSafeRegistry } from "../src/serverEntry.ts";

type Refusal = { code?: string };
const refused = (code: string) => (error: Refusal) => error.code === code;

// Values below are synthetic test strings, never real credentials.
function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "polyth-move-safe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const spaceRoot = join(root, "space-x");
  mkdirSync(spaceRoot, { recursive: true });
  const storage = createSpaceStorage(spaceRoot);
  const members = new Set(["olha", "bohdan"]);
  const own = new Map<string, SecureSafeService>();
  const people = {
    isMember: (userId: string, spaceId: string) => spaceId === "spc_x" && members.has(userId),
    credentialVault(userId: string) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(userId)) throw Object.assign(new Error("userId is invalid"), { code: "invalid-input" });
      if (!own.has(userId)) own.set(userId, createSecureSafeService({ dataDir: join(root, "people", userId), localOnly: true }));
      return own.get(userId)!;
    },
  } as unknown as PeopleHost;
  const services = createServerServiceRegistry();
  const host = {
    services,
    people,
    spaceStorage: () => storage,
    forSpace: () => ({ projects: { get: async (id: string) => (id === "prj_here" ? { id } : undefined) } }),
  } as unknown as ServerPackageHost;
  const routes = registerPackage(host).routes!;
  const as = (userId: string, role = "member", extra: object = {}) =>
    ({ spaceId: "spc_x", userId, storageDir: spaceRoot, role, ...extra }) as SpaceContext;
  const registry = services.require(SPACE_SECURE_SAFE) as ReturnType<typeof createSpaceSafeRegistry>;
  const call = async <T = SecureSafeEntryDto>(space: SpaceContext, method: string, path: string, input: Record<string, unknown> = {}): Promise<T> => {
    let payload: unknown;
    const handled = await (routes as RouteHandler)({
      path: `/api/secure-safe${path}`, method, space,
      body: async () => input,
      json: (_status: number, value: unknown) => { payload = value; },
    } as never);
    assert.equal(handled, true, `${method} ${path} is routed`);
    return payload as T;
  };
  const handles = async (space: SpaceContext) => ({
    own: (await call<SecureSafeEntryDto[]>(space, "GET", "/personal")).map((entry) => entry.handle),
    space: (await call<SecureSafeEntryDto[]>(space, "GET", "")).map((entry) => entry.handle),
  });
  /** What a run in the Space gets for a handle, as this person or as system work. */
  const resolves = (ref: string, actorUserId?: string) => registry.forSpace(as("olha")).resolveExecutionEnv!({
    projectId: "prj_here", envRefs: [ref], ...(actorUserId ? { actorUserId } : {}),
  }).env[ref];
  return { root, spaceRoot, services, registry, as, call, handles, resolves, personOf: (userId: string) => people.credentialVault!(userId, "secure-safe") };
}

test("an owner gives a personal credential to the Space, value and all, and takes it back", async (t) => {
  const f = fixture(t);
  const olha = f.as("olha", "owner");
  const created = await f.call(olha, "POST", "/personal", { handle: "NEWS_KEY", label: "News key", purpose: "Morning digest", kind: "password", approval: "always", value: "synthetic-news-value" });
  // The very thing the move is for: work no person started can't see it yet.
  assert.throws(() => f.resolves("POLYTH_SAFE_NEWS_KEY"), refused("not-found"));

  const shared = await f.call(olha, "PATCH", `/personal/${created.id}`, { partition: "space", label: "News key (Space)" });
  assert.deepEqual(await f.handles(olha), { own: [], space: ["NEWS_KEY"] });
  assert.equal(f.resolves("POLYTH_SAFE_NEWS_KEY"), "synthetic-news-value");
  assert.equal(f.resolves("POLYTH_SAFE_NEWS_KEY", "bohdan"), "synthetic-news-value");
  // The same credential, edited in the same save; the answer holds no value.
  assert.deepEqual(
    { ...shared, updatedAt: 0 },
    { ...created, label: "News key (Space)", revision: created.revision + 1, updatedAt: 0 },
  );
  assert.doesNotMatch(JSON.stringify(shared), /synthetic-news-value/);
  assert.doesNotMatch(readFileSync(join(f.root, "people", "olha", "secure-safe-secrets.json"), "utf8"), /synthetic-news-value/);

  await f.call(olha, "PATCH", `/${created.id}`, { partition: "personal" });
  assert.deepEqual(await f.handles(olha), { own: ["NEWS_KEY"], space: [] });
  assert.equal(f.resolves("POLYTH_SAFE_NEWS_KEY", "olha"), "synthetic-news-value");
  assert.throws(() => f.resolves("POLYTH_SAFE_NEWS_KEY", "bohdan"), refused("not-found"));
  assert.doesNotMatch(readFileSync(join(f.spaceRoot, "secure-safe", "secure-safe-secrets.json"), "utf8"), /synthetic-news-value/);
});

test("a move can replace the value; naming the place it is already in is a plain edit", async (t) => {
  const f = fixture(t);
  const olha = f.as("olha", "admin");
  const { id } = await f.call(olha, "POST", "/personal", { handle: "npm", label: "npm", value: "synthetic-old" });
  assert.equal((await f.call(olha, "PATCH", `/personal/${id}`, { partition: "personal", label: "npm token" })).label, "npm token");
  assert.deepEqual(await f.handles(olha), { own: ["npm"], space: [] });
  await f.call(olha, "PATCH", `/personal/${id}`, { partition: "space", value: "synthetic-new" });
  assert.equal(f.resolves("POLYTH_SAFE_NPM"), "synthetic-new");
  await assert.rejects(f.call(olha, "PATCH", `/${id}`, { partition: "everyone" }), refused("invalid-input"));
  await assert.rejects(f.call(olha, "PATCH", "/personal/missing", { partition: "space" }), refused("not-found"));
});

test("a short value moves as it is, or gives way to any other; its mark goes with it", async (t) => {
  const f = fixture(t);
  const olha = f.as("olha", "owner");
  const marks = async (space: SpaceContext, path: string) =>
    (await f.call<SecureSafeEntryView[]>(space, "GET", path)).map((entry) => [entry.label, entry.valueTooShort ?? false]);
  const everywhere = async () => ({ own: await marks(olha, "/personal"), space: await marks(olha, "") });
  const { id } = await f.call(olha, "POST", "/personal", { handle: "PIN", label: "Door", value: "42" });
  assert.deepEqual(await everywhere(), { own: [["Door", true]], space: [] });

  // A blank value is no new value.
  const shared = await f.call(olha, "PATCH", `/personal/${id}`, { partition: "space", label: "Front door", value: " " });
  assert.equal("valueTooShort" in shared, false, "only the lists carry the mark");
  assert.deepEqual(await everywhere(), { own: [], space: [["Front door", true]] });
  assert.equal(f.resolves("POLYTH_SAFE_PIN"), "42");
  // Shown to whoever can replace it, and to no one else.
  assert.deepEqual(await marks(f.as("bohdan"), ""), [["Front door", false]]);
  assert.deepEqual(await marks(f.as("bohdan", "member", { instanceOwner: true }), ""), [["Front door", true]]);
  for (const name of ["secure-safe.json", "forbidden-config.json"]) {
    assert.doesNotMatch(readFileSync(join(f.spaceRoot, "secure-safe", name), "utf8"), /short/i);
  }

  await f.call(olha, "PATCH", `/${id}`, { partition: "personal", value: "7" });
  assert.deepEqual(await everywhere(), { own: [["Front door", true]], space: [] });
  assert.equal(f.resolves("POLYTH_SAFE_PIN", "olha"), "7");
  await f.call(olha, "PATCH", `/personal/${id}`, { partition: "space", value: "synthetic-code" });
  assert.deepEqual(await everywhere(), { own: [], space: [["Front door", false]] });
  assert.equal(f.resolves("POLYTH_SAFE_PIN"), "synthetic-code");
});

test("only those who manage the Space's credentials move one in or out", async (t) => {
  const f = fixture(t);
  const member = f.as("bohdan");
  const own = await f.call(member, "POST", "/personal", { handle: "gh", label: "GitHub", value: "synthetic-gh" });
  await assert.rejects(f.call(member, "PATCH", `/personal/${own.id}`, { partition: "space" }), refused("forbidden"));
  assert.deepEqual(await f.handles(member), { own: ["gh"], space: [] });

  const shared = await f.call(f.as("olha", "admin"), "POST", "", { handle: "deploy", label: "Deploy", value: "synthetic-deploy" });
  await assert.rejects(f.call(member, "PATCH", `/${shared.id}`, { partition: "personal" }), refused("forbidden"));
  assert.deepEqual(await f.handles(member), { own: ["gh"], space: ["deploy"] });
  // No role reaches into another person's partition, the instance owner's neither.
  for (const space of [f.as("olha", "owner"), f.as("olha", "member", { instanceOwner: true })]) {
    await assert.rejects(f.call(space, "PATCH", `/personal/${own.id}`, { partition: "space" }), refused("not-found"));
  }
  // System work has no partition of its own to take a Space credential into.
  await assert.rejects(f.call(f.as("system:runtime", "owner"), "PATCH", `/${shared.id}`, { partition: "personal" }), refused("unsupported"));
  assert.deepEqual(await f.handles(member), { own: ["gh"], space: ["deploy"] });
});

test("the instance owner manages the credentials of every Space they belong to", async (t) => {
  const f = fixture(t);
  const owner = f.as("olha", "member", { instanceOwner: true });
  assert.deepEqual(await f.call<object>(owner, "GET", "/access"), { canManageSpace: true, personal: true, canMove: true });
  const created = await f.call(owner, "POST", "", { handle: "deploy", label: "Deploy", value: "synthetic-deploy" });
  await f.call(owner, "PATCH", `/${created.id}`, { partition: "personal" });
  await f.call(owner, "PATCH", `/personal/${created.id}`, { partition: "space" });
  assert.deepEqual(await f.call<object>(owner, "DELETE", `/${created.id}`), { ok: true });

  // The mark is the server's own; anything but its `true` grants nothing.
  assert.equal(managesSpaceVault(f.as("bohdan", "member")), false);
  assert.equal(managesSpaceVault(f.as("bohdan", "member", { instanceOwner: false })), false);
  assert.equal(managesSpaceVault(f.as("bohdan", "member", { instanceOwner: "true" })), false);
  assert.deepEqual(await f.call<object>(f.as("bohdan"), "GET", "/access"), { canManageSpace: false, personal: true, canMove: false });
});

test("a short name taken on the other side refuses the move and changes nothing", async (t) => {
  const f = fixture(t);
  const olha = f.as("olha", "owner");
  const own = await f.call(olha, "POST", "/personal", { handle: "deploy", label: "Mine", value: "synthetic-mine" });
  await f.call(olha, "POST", "", { handle: "DEPLOY", label: "Shared", value: "synthetic-shared" });
  await assert.rejects(f.call(olha, "PATCH", `/personal/${own.id}`, { partition: "space", label: "Renamed" }), refused("conflict"));
  assert.equal((await f.call<SecureSafeEntryDto[]>(olha, "GET", "/personal"))[0]!.label, "Mine");
  assert.equal(f.resolves("POLYTH_SAFE_DEPLOY", "olha"), "synthetic-mine");
  assert.equal(f.resolves("POLYTH_SAFE_DEPLOY"), "synthetic-shared");
  // A new short name in the same save settles it.
  await f.call(olha, "PATCH", `/personal/${own.id}`, { partition: "space", handle: "deploy-2" });
  assert.deepEqual(await f.handles(olha), { own: [], space: ["DEPLOY", "deploy-2"] });
});

test("a credential limited to a project moves only into the Space that has the project", async (t) => {
  const f = fixture(t);
  const olha = f.as("olha", "owner");
  const add = (handle: string, projectId: string) =>
    f.call(olha, "POST", "/personal", { handle, label: handle, scope: "project", projectId, value: `synthetic-${handle}` });
  const here = await add("here", "prj_here");
  const elsewhere = await add("elsewhere", "prj_elsewhere");
  assert.equal((await f.call(olha, "PATCH", `/personal/${here.id}`, { partition: "space" })).projectId, "prj_here");
  await assert.rejects(f.call(olha, "PATCH", `/personal/${elsewhere.id}`, { partition: "space" }), refused("invalid-input"));
  assert.deepEqual(await f.handles(olha), { own: ["elsewhere"], space: ["here"] });
  // Lifting the limit in the same save makes it a key for the whole Space.
  assert.equal((await f.call(olha, "PATCH", `/personal/${elsewhere.id}`, { partition: "space", scope: "global" })).projectId, undefined);
});

test("a failed write leaves the credential where it was; an interrupted move finishes on the next try", async (t) => {
  const f = fixture(t);
  const olha = f.as("olha", "owner");
  const { id } = await f.call(olha, "POST", "/personal", { handle: "npm", label: "npm", value: "synthetic-npm" });
  const mine = f.personOf("olha");
  const shared = f.registry.forSpace(olha);
  await shared.create({ handle: "other", label: "Other", value: "synthetic-other" });
  // A directory in the file's place makes that store's next write fail.
  const breaks = async (dir: string) => {
    const file = join(dir, "secure-safe.json");
    rmSync(file);
    mkdirSync(join(file, "blocked"), { recursive: true });
    await assert.rejects(f.call(olha, "PATCH", `/personal/${id}`, { partition: "space" }));
    rmSync(file, { recursive: true });
  };
  await breaks(join(f.spaceRoot, "secure-safe"));
  assert.deepEqual(await f.handles(olha), { own: ["npm"], space: ["other"] });
  await breaks(join(f.root, "people", "olha"));
  assert.deepEqual(await f.handles(olha), { own: ["npm"], space: ["other"] });
  assert.equal(f.resolves("POLYTH_SAFE_NPM", "olha"), "synthetic-npm");

  // What a crash between the two writes leaves: the same entry on both sides.
  const copyDir = join(f.root, "copy");
  const copy = createSecureSafeService({ dataDir: copyDir, localOnly: true });
  const twin = await copy.create({ handle: "twin", label: "Twin", value: "synthetic-twin" });
  const halfway = createSecureSafeService({ dataDir: copyDir, localOnly: true });
  await moveSecureSafeEntry(copy, shared, twin.id);
  await moveSecureSafeEntry(halfway, shared, twin.id);
  assert.deepEqual([halfway.list().length, shared.list().filter((entry) => entry.id === twin.id).length], [0, 1]);
  assert.equal(f.resolves("POLYTH_SAFE_TWIN"), "synthetic-twin");
  assert.equal(mine.list().length, 1);
});

test("a package's view of the Vault cannot move credentials", async (t) => {
  const f = fixture(t);
  const { id } = await f.registry.forSpace(f.as("olha", "owner")).create({ handle: "npm", label: "npm", value: "synthetic-npm" });
  const facade = bindPackageServices(f.services, "google").require(SPACE_SECURE_SAFE).forSpace(f.as("olha", "owner"));
  const sink = createSecureSafeService({ dataDir: join(f.root, "sink"), localOnly: true });
  await assert.rejects(moveSecureSafeEntry(facade, sink, id), refused("unsupported"));
  assert.deepEqual([facade.list().length, sink.list().length], [1, 0]);
});
