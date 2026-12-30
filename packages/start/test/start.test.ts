import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project, RouteRequest, SpaceContext } from "@polyth/contracts";
import type { AgentEventPublication, PackageGuideContribution, ServerPackageHost } from "@polyth/plugins";
import { PACKAGE_GUIDES, AGENT_EVENT_SOURCES, serverServiceKey } from "@polyth/plugins";
import { localWeek, tuneDue, weeklyDue } from "../src/clock.ts";
import { START_DIR, START_FILES, START_WAKE_SCRIPT, digestEveryOf, startCharter, startProfileFiles } from "../src/content.ts";
import { syncStartFiles } from "../src/files.ts";
import { GUIDE_PAGE_MAX_CHARS, guideFiles, newsItems } from "../src/guide.ts";
import { startGuide } from "../src/ownGuide.ts";
import { COMPASS_DAYS, compassOnRail } from "../src/index.ts";
import registerPackage, { START_TRIGGER_ID } from "../src/serverEntry.ts";

const roots: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-start-"));
  roots.push(dir);
  return dir;
};
after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

// 2026-12-21 is a Monday.
const KYIV = "Europe/Kyiv";
const at = (iso: string): number => Date.parse(iso);

test("weekly digest is due from Monday 10:00 local time, once per period", () => {
  const createdAt = at("2026-12-10T12:00:00Z");
  // Monday 09:59 in Kyiv (UTC+2) is 07:59Z: not yet.
  assert.equal(weeklyDue({ now: at("2026-12-21T07:59:00Z"), timeZone: KYIV, every: 1, createdAt }), undefined);
  const week = weeklyDue({ now: at("2026-12-21T08:00:00Z"), timeZone: KYIV, every: 1, createdAt });
  assert.equal(typeof week, "number");
  // Already sent this week.
  assert.equal(weeklyDue({ now: at("2026-12-23T12:00:00Z"), timeZone: KYIV, every: 1, lastWeek: week, createdAt }), undefined);
  // Fortnightly skips the next week, then fires.
  assert.equal(weeklyDue({ now: at("2026-12-28T09:00:00Z"), timeZone: KYIV, every: 2, lastWeek: week, createdAt }), undefined);
  assert.equal(weeklyDue({ now: at("2027-01-04T09:00:00Z"), timeZone: KYIV, every: 2, lastWeek: week, createdAt }), week! + 2);
  // Off never fires; a person met this week waits for next Monday.
  assert.equal(weeklyDue({ now: at("2026-12-21T09:00:00Z"), timeZone: KYIV, every: 0, createdAt }), undefined);
  assert.equal(weeklyDue({ now: at("2026-12-22T09:00:00Z"), timeZone: KYIV, every: 1, createdAt: at("2026-12-21T09:00:00Z") }), undefined);
  // Sunday late evening in Kyiv is still the previous local week.
  assert.equal(localWeek(at("2026-12-20T21:30:00Z"), KYIV), localWeek(at("2026-12-14T09:00:00Z"), KYIV));
  assert.equal(localWeek(at("2026-12-20T22:30:00Z"), KYIV), week);
  assert.deepEqual([1, 2, 3, 4, 8].map(tuneDue), [false, false, false, true, true]);
});

test("digest frequency comes from the person's tuning file", () => {
  assert.equal(digestEveryOf(undefined), 1);
  assert.equal(digestEveryOf(startProfileFiles("uk")["profile/tuning.md"]), 1);
  assert.equal(digestEveryOf("digest: every 2 weeks"), 2);
  assert.equal(digestEveryOf("Digest: monthly"), 4);
  assert.equal(digestEveryOf("digest: off"), 0);
});

test("the charter stays a small router that names its layers", () => {
  const charter = startCharter("uk");
  // ~4 characters a token: keep the per-conversation cost near 400 tokens.
  assert.ok(charter.length < 2_000, `charter is ${charter.length} characters`);
  assert.match(charter, /Never read them all/);
  assert.match(charter, /"uk"/);
  for (const wake of ["weekly", "release", "tune", "first-run"]) assert.ok(START_FILES[`wakes/${wake}.md`], wake);
  for (const text of Object.values(START_FILES)) assert.ok(text.length < 1_500, "each layer stays short");
});

const runScript = (events: unknown[]): { action: string; note?: string; reason?: string } =>
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function("events", "agent", START_WAKE_SCRIPT)(events, { name: "Start", runsToday: 0, lastRunAt: null });

test("the wake script skips quiet weeks for free and names the one file to read", () => {
  const weekly = (fields: Record<string, string>) => [{ kind: "integration", at: 1, outcome: "weekly", fields }];
  assert.equal(runScript(weekly({ chats: "0", newsUnseen: "0", tune: "no" })).action, "skip");
  assert.equal(runScript(weekly({ chats: "5", newsUnseen: "0", digest: "off" })).action, "skip");
  const busy = runScript(weekly({ chats: "5", newsUnseen: "1", newsIds: "start/meet-start", tune: "yes" }));
  assert.equal(busy.action, "run");
  assert.match(busy.note!, new RegExp(`${START_DIR}/wakes/weekly\\.md`));
  assert.match(busy.note!, /tune=yes/);
  assert.equal(runScript([{ kind: "integration", at: 1, outcome: "release", fields: { newsUnseen: "0" } }]).action, "skip");
  assert.match(runScript([{ kind: "integration", at: 1, outcome: "release", fields: { newsUnseen: "2", newsIds: "a/b" } }]).note!, /wakes\/release\.md/);
});

test("managed files follow the package only while the person has not edited them", () => {
  const folder = tmp();
  const ledger: Record<string, string> = {};
  const first = syncStartFiles(folder, { "core/voice.md": "v1" }, { "profile/tuning.md": "mine" }, ledger);
  assert.deepEqual(first, { "core/voice.md": "written", "profile/tuning.md": "written" });
  assert.equal(syncStartFiles(folder, { "core/voice.md": "v2" }, {}, ledger)["core/voice.md"], "written");
  assert.equal(readFileSync(join(folder, START_DIR, "core/voice.md"), "utf8"), "v2");
  writeFileSync(join(folder, START_DIR, "core/voice.md"), "my own voice");
  writeFileSync(join(folder, START_DIR, "profile/tuning.md"), "digest: off");
  const third = syncStartFiles(folder, { "core/voice.md": "v3" }, { "profile/tuning.md": "default again" }, ledger);
  assert.deepEqual(third, { "core/voice.md": "kept-edit", "profile/tuning.md": "unchanged" });
  assert.equal(readFileSync(join(folder, START_DIR, "core/voice.md"), "utf8"), "my own voice");
  assert.equal(readFileSync(join(folder, START_DIR, "profile/tuning.md"), "utf8"), "digest: off");
  // Paths that could leave the folder are refused outright.
  assert.equal(syncStartFiles(folder, { "../escape.md": "x" }, {}, ledger)["../escape.md"], "skipped");
});

test("a symlinked .agents folder is never written through", () => {
  const folder = tmp();
  const elsewhere = tmp();
  symlinkSync(elsewhere, join(folder, ".agents"));
  const out = syncStartFiles(folder, { "core/voice.md": "v1" }, {}, {});
  assert.equal(out["core/voice.md"], "skipped");
  assert.equal(existsSync(join(elsewhere, "start")), false);
});

const sample: PackageGuideContribution = {
  packageId: "sample",
  title: { en: "Sample", uk: "Зразок" },
  summary: "One line",
  keywords: ["sample"],
  page: "x".repeat(GUIDE_PAGE_MAX_CHARS + 50),
  news: [
    { id: "old", date: "2026-01-01", title: "Old", body: "b", media: { kind: "image", src: "http://insecure.example/x.png" } },
    { id: "new", date: "2026-12-01", title: { en: "New", uk: "Нове" }, body: "b", badge: ["[data-guide=\"x\"]"],
      spotlight: [{ anchors: ["[data-guide=\"x\"]"], title: "T", body: "B" }] },
    { id: "Bad Id", date: "2026-12-02", title: "x", body: "y" },
    { id: "bad-date", date: "Dec 2", title: "x", body: "y" },
  ],
};

test("news is validated, translated, newest first, and pictures stay https or same-origin", () => {
  const items = newsItems([sample, startGuide], "uk", new Set(["sample/old"]));
  assert.deepEqual(items.map((i) => i.key), ["start/phone-composer", "start/meet-start", "sample/new", "sample/old"]);
  const fresh = items.find((i) => i.key === "sample/new")!;
  assert.equal(fresh.title, "Нове");
  assert.equal(fresh.seen, false);
  assert.equal(fresh.spotlight?.length, 1);
  const old = items.find((i) => i.key === "sample/old")!;
  assert.equal(old.seen, true);
  assert.equal(old.media, undefined, "an http picture is dropped");
  // A locale without its own text falls back to English.
  assert.equal(newsItems([sample], "de", new Set())[0]!.title, "New");
});

test("an item keeps its glyph, its place line, its device and the place a step opens, when they are well formed", () => {
  const item = (id: string, extra: object) => ({ id, date: "2026-12-01", title: id, body: "b", ...extra });
  const items = newsItems([{ packageId: "sample", title: "Sample", summary: "s", news: [
    item("good", { icon: "planner", where: { en: "Agent page", uk: "Сторінка агента" }, device: "phone",
      spotlight: [{ place: "agents/plan", anchors: [".x"], title: "T", body: "B" }] }),
    item("bad", { icon: "../x", device: "watch",
      spotlight: [{ place: "javascript:alert(1)", anchors: [".x"], title: "T", body: "B" }] }),
  ] } as unknown as PackageGuideContribution], "uk", new Set());
  const good = items.find((i) => i.key === "sample/good")!;
  assert.deepEqual([good.icon, good.where, good.device, good.spotlight?.[0]?.place],
    ["planner", "Сторінка агента", "phone", "agents/plan"]);
  const bad = items.find((i) => i.key === "sample/bad")!;
  assert.deepEqual([bad.icon, bad.device, bad.spotlight?.[0]?.place], [undefined, undefined, undefined]);
});

test("the handbook is an index plus one page per package, each bounded", () => {
  const files = guideFiles([sample, startGuide], "uk", new Set());
  assert.match(files["guide/_index.md"]!, /guide\/sample\.md: Зразок: One line \[sample\]/);
  assert.match(files["guide/_index.md"]!, /guide\/start\.md: Старт/);
  assert.ok(files["guide/sample.md"]!.length < GUIDE_PAGE_MAX_CHARS + 200);
  assert.match(files["guide/sample.md"]!, /\(cut: /);
  assert.match(files["news/_index.md"]!, /\[new\] 2026-12-01 sample\/new: Нове/);
  // Items with a guide carry the link the agent offers as "Show me".
  assert.match(files["news/_index.md"]!, /start\/meet-start: .*\(guide: polyth:\/\/guide\/start\/meet-start\)/);
  assert.match(startCharter("en"), /\[Show me\]\(polyth:\/\/guide\/<news key>\)/);
});

// ---- the package against a fake host ---------------------------------------------

interface FakeAgent { id: string; ownerUserId?: string; projectId: string; prompt: string; input: Record<string, unknown> }

function fakeHost(opts: { personal?: boolean } = {}) {
  const storage = tmp();
  const folderA = tmp();
  const services = new Map<string, unknown>();
  const agents = new Map<string, FakeAgent>();
  const published: AgentEventPublication[] = [];
  const projectA: Project = { id: "p-alice", name: "Alice", path: folderA, createdAt: 0, ...(opts.personal === false ? {} : { personal: true as const }) };
  const shared: Project = { id: "p-shared", name: "Shared", path: tmp(), createdAt: 0 };
  const room: Project = { id: "p-room", name: "Shared", path: tmp(), createdAt: 0, parentProjectId: "p-shared" };
  const space = (userId: string, spaceId = "s1"): SpaceContext => ({ spaceId, userId, role: "member" } as SpaceContext);
  services.set("polyth.service.agents", {
    get: (id: string) => agents.get(id),
    create: (input: Record<string, unknown>) => {
      const id = `agent-${agents.size + 1}`;
      agents.set(id, { id, ownerUserId: input.ownerUserId as string, projectId: input.projectId as string, prompt: input.prompt as string, input });
      return { id };
    },
    update: (id: string, patch: Record<string, unknown>) => { const a = agents.get(id)!; if (typeof patch.prompt === "string") a.prompt = patch.prompt; return a; },
  });
  services.set("polyth.service.agents.event-sources", {
    register: () => ({ dispose() {} }),
    publish: (event: AgentEventPublication) => { published.push(event); },
    subscribed: () => [],
  });
  const host = {
    pluginId: "start",
    storageDir: storage,
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
      require: (key: { id: string }) => services.get(key.id),
    },
    spaceStorage: (ctx: SpaceContext) => ({
      root: join(storage, ctx.spaceId),
      packageDir: (id: string) => { const dir = join(storage, ctx.spaceId, "packages", id); mkdirSync(dir, { recursive: true }); return dir; },
      path: (rel: string) => join(storage, ctx.spaceId, rel),
    }),
    systemSpaceContext: (spaceId: string) => ({ spaceId, userId: "system:start", role: "owner" }),
    personSpaceContext: (userId: string, spaceId: string) => (spaceId === "s1" && (userId === "alice" || userId === "bob") ? space(userId) : undefined),
    forSpace: (ctx: SpaceContext) => ({
      projects: {
        // Each person sees only their own private places, plus the shared project.
        list: async () => ctx.userId === "alice" ? [projectA, shared] : [shared],
        get: async (id: string) => (id === projectA.id && ctx.userId === "alice") ? projectA : id === shared.id ? shared : (id === room.id && ctx.userId === "bob") ? room : undefined,
        ensurePrivateRoom: async (parent: string) => { if (parent !== shared.id || ctx.userId !== "bob") throw Object.assign(new Error("no"), { code: "not-found" }); return room; },
      },
      sessions: {
        // One chat touched the day before the clock test's Monday, one in Start's own folder.
        summaries: async () => ({
          sessions: [
            { id: "c1", projectId: shared.id, updatedAt: Date.now() + 7 * 24 * 60 * 60_000 },
            { id: "c2", projectId: projectA.id, updatedAt: Date.now() + 7 * 24 * 60 * 60_000 },
          ],
          complete: true,
          revision: 1,
        }),
      },
    }),
  } as unknown as ServerPackageHost;
  return { host, agents, published, folderA, room, space, services };
}

async function call(pkg: { routes?: (rc: RouteRequest) => Promise<boolean> | boolean }, space: SpaceContext, method: string, path: string, body: Record<string, unknown> = {}) {
  let status = 0;
  let payload: Record<string, unknown> = {};
  const url = new URL(`http://x${path}`);
  const rc = {
    method, path: url.pathname, url, space,
    body: async () => body,
    json: (s: number, b: Record<string, unknown>) => { status = s; payload = b; },
  } as unknown as RouteRequest;
  await pkg.routes!(rc);
  return { status, payload };
}

test("Start provisions one agent per person in their private folder, with its layers", async () => {
  const { host, agents, folderA, space, services } = fakeHost();
  const pkg = registerPackage(host);
  assert.ok(services.get(PACKAGE_GUIDES.id), "the handbook registry is provided at registration");
  await pkg.onEnable?.();
  const first = await call(pkg, space("alice"), "POST", "/api/start/ensure", { locale: "uk", timeZone: KYIV, projectId: "p-shared" });
  assert.equal(first.status, 200);
  assert.equal(first.payload.created, true);
  assert.equal(first.payload.projectId, "p-alice", "the Personal project wins over the open project");
  const agent = agents.get(first.payload.agentId as string)!;
  assert.equal(agent.ownerUserId, "alice");
  assert.equal(agent.input.title, "Старт");
  assert.equal(agent.input.icon, "compass");
  assert.deepEqual(agent.input.target, { mode: "new-session-per-run" });
  assert.equal(agent.input.conversations, "manual", "a package made it, so the person's default does not apply");
  const trigger = (agent.input.eventTriggers as Array<Record<string, unknown>>)[0]!;
  assert.equal(trigger.id, START_TRIGGER_ID);
  assert.equal(trigger.script, START_WAKE_SCRIPT);
  for (const rel of ["core/voice.md", "wakes/weekly.md", "guide/_index.md", "guide/start.md", "news/_index.md", "profile/tuning.md"]) {
    assert.ok(existsSync(join(folderA, START_DIR, rel)), rel);
  }
  // Two tabs at once still make one agent.
  const [a, b] = await Promise.all([
    call(pkg, space("alice"), "POST", "/api/start/ensure", { locale: "uk" }),
    call(pkg, space("alice"), "POST", "/api/start/ensure", { locale: "uk" }),
  ]);
  assert.equal(a.payload.agentId, first.payload.agentId);
  assert.equal(b.payload.agentId, first.payload.agentId);
  assert.equal(agents.size, 1);
  await pkg.onDisable?.();
});

test("without a Personal project Start lives in the person's private room of the open project", async () => {
  const { host, agents, room, space } = fakeHost({ personal: false });
  const pkg = registerPackage(host);
  await pkg.onEnable?.();
  const bob = await call(pkg, space("bob"), "POST", "/api/start/ensure", { projectId: "p-shared" });
  assert.equal(bob.status, 200);
  assert.equal(bob.payload.projectId, room.id);
  assert.equal(agents.get(bob.payload.agentId as string)!.ownerUserId, "bob");
  assert.ok(existsSync(join(room.path, START_DIR, "core/voice.md")));
  await pkg.onDisable?.();
});

test("background work, viewers and deleted agents are respected", async () => {
  const { host, agents, space } = fakeHost();
  const pkg = registerPackage(host);
  await pkg.onEnable?.();
  const system = await call(pkg, { spaceId: "s1", userId: "system:x", role: "owner" } as SpaceContext, "POST", "/api/start/ensure");
  assert.equal(system.status, 403);
  const viewer = await call(pkg, { spaceId: "s1", userId: "alice", role: "viewer" } as SpaceContext, "POST", "/api/start/ensure");
  assert.equal(viewer.status, 403);
  const made = await call(pkg, space("alice"), "POST", "/api/start/ensure");
  agents.delete(made.payload.agentId as string);
  const again = await call(pkg, space("alice"), "POST", "/api/start/ensure");
  assert.deepEqual(again.payload, { declined: true }, "a deleted Start is not recreated by itself");
  assert.equal(agents.size, 0);
  const asked = await call(pkg, space("alice"), "POST", "/api/start/ensure", { recreate: true });
  assert.equal(asked.payload.created, true);
  await pkg.onDisable?.();
});

test("the compass stays on the rail for two weeks or while news is unseen", () => {
  const day = 86_400_000;
  const metAt = Date.UTC(2026, 11, 1);
  assert.equal(COMPASS_DAYS, 14);
  assert.equal(compassOnRail({ metAt: null, unseen: 0, now: metAt }), true, "before Start met them");
  assert.equal(compassOnRail({ metAt, unseen: 0, now: metAt + 13 * day }), true);
  assert.equal(compassOnRail({ metAt, unseen: 0, now: metAt + 14 * day }), false, "after two weeks: Agents page only");
  assert.equal(compassOnRail({ metAt, unseen: 2, now: metAt + 90 * day }), true, "unseen news brings it back");
});

test("news routes record only known keys, per person", async () => {
  const { host, space } = fakeHost();
  const pkg = registerPackage(host);
  await pkg.onEnable?.();
  await call(pkg, space("alice"), "POST", "/api/start/ensure");
  const before = await call(pkg, space("alice"), "GET", "/api/start/news?locale=uk");
  const items = before.payload.items as Array<{ key: string; seen: boolean; title: string }>;
  assert.equal(typeof before.payload.metAt, "number", "the compass counts its two weeks from here");
  assert.equal(items.find((i) => i.key === "start/meet-start")?.title, "Знайомтеся: Старт, ваш провідник");
  const seen = await call(pkg, space("alice"), "POST", "/api/start/news/seen", { keys: ["start/meet-start", "made/up"] });
  assert.equal(seen.payload.seen, 1);
  const afterAlice = await call(pkg, space("alice"), "GET", "/api/start/news");
  const afterItems = afterAlice.payload.items as Array<{ key: string; seen: boolean }>;
  assert.deepEqual(afterItems.filter((i) => i.seen).map((i) => i.key), ["start/meet-start"], "only the named item");
  // Bob's record is his own.
  const bob = await call(pkg, space("bob"), "GET", "/api/start/news");
  assert.equal(bob.payload.metAt, null, "Bob has not met Start yet");
  assert.ok((bob.payload.items as Array<{ seen: boolean }>).every((i) => !i.seen));
  await pkg.onDisable?.();
});

test("the clock sends one targeted weekly wake and a late release nudge", async () => {
  const { host, published, space, services } = fakeHost();
  const pkg = registerPackage(host);
  await pkg.onEnable?.();
  const made = await call(pkg, space("alice"), "POST", "/api/start/ensure", { timeZone: KYIV });
  await call(pkg, space("alice"), "GET", "/api/start/news");
  assert.equal(services.get(AGENT_EVENT_SOURCES.id) !== undefined, true);
  // A person met today gets their first digest next Monday, 10:00 local.
  const monday = Date.now() + 8 * 24 * 60 * 60_000;
  const sent = await pkg.tick(monday);
  const weekly = published.filter((e) => e.type === "weekly");
  assert.equal(weekly.length, 1);
  assert.deepEqual(weekly[0]!.target, { agentId: made.payload.agentId, triggerId: START_TRIGGER_ID });
  assert.equal(weekly[0]!.spaceId, "s1");
  assert.equal(weekly[0]!.fields?.chats, "1");
  // The news shown days ago and still unopened wakes Start once.
  assert.equal(published.filter((e) => e.type === "release").length, 1);
  assert.equal(sent, 2);
  assert.equal(await pkg.tick(monday + 60_000), 0, "nothing twice");
  await pkg.onDisable?.();
});

test("other packages contribute handbook pages through the service key", async () => {
  const { host, services } = fakeHost();
  registerPackage(host);
  const registry = services.get(serverServiceKey<{ register(c: PackageGuideContribution): { dispose(): void }; list(): readonly PackageGuideContribution[] }>("guide.contributions").id) as {
    register(c: PackageGuideContribution): { dispose(): void }; list(): readonly PackageGuideContribution[];
  };
  const off = registry.register(sample);
  assert.deepEqual(registry.list().map((c) => c.packageId), ["sample", "start"]);
  off.dispose();
  assert.deepEqual(registry.list().map((c) => c.packageId), ["start"]);
});
