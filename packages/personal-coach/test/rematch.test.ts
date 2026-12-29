// REMATCH coach sync over a real HTTP server and the real package entry: what a phone sends, what a tool reads and publishes.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { RouteRequest, SpaceContext } from "@polyth/contracts";
import { SERVER_APPLICATION_SURFACE, serverServiceKey } from "@polyth/plugins";
import registerPackage from "../src/serverEntry.ts";
import { fakePeople, personFile } from "./fakePeople.ts";
import { coachRow } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

type Json = Record<string, any>;
const HOOK = "/hooks/coach/rematch/v1";
const FIXTURES = join(import.meta.dirname, "fixtures");
const contract = (): Json => JSON.parse(readFileSync(join(FIXTURES, "rematch-sync.contract.json"), "utf8")) as Json;
/** Two people in two Spaces, one Coach project each. */
const PLACES = [{ id: "coach-a", spaceId: "space-a", ownerUserId: "alice" }, { id: "coach-b", spaceId: "space-b", ownerUserId: "bob" }];

const closers: Array<() => Promise<unknown>> = [];
after(async () => { for (const close of closers) await close(); });

async function start(options: { origin?: string | null; root?: string } = {}) {
  const root = options.root ?? tempDir(join(tmpdir(), "polyth-coach-rematch-"));
  const clock = { t: Date.parse("2026-12-30T12:00:00Z") };
  const members = new Set(PLACES.map(({ ownerUserId }) => ownerUserId));
  const space = (userId: string, spaceId: string): SpaceContext => ({ spaceId, spaceSlug: spaceId, userId, role: "owner", deployment: "local-trusted", storageDir: root });
  const rows = PLACES.map(({ id, spaceId }) => coachRow(id, spaceId));
  const registry = createCapabilityContributionRegistry();
  const services = new Map<string, unknown>([
    [serverServiceKey("harness.capabilities").id, registry],
    [SERVER_APPLICATION_SURFACE.id, { publicOrigin: () => (options.origin === undefined ? "https://polyth.example" : options.origin) }],
  ]);
  const pkg = registerPackage({
    pluginId: "personal-coach",
    services: { provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); }, get: (key: { id: string }) => services.get(key.id), require: (key: { id: string }) => services.get(key.id) },
    people: fakePeople(root),
    store: { projection: async () => undefined },
    projects: { get: async (id: string) => rows.find((row) => row.id === id), list: async () => rows },
    forSpace: (ctx: SpaceContext) => ({ projects: { get: async (id: string) => rows.find((row) => row.id === id && row.spaceId === ctx.spaceId) }, sessions: {} }),
    personSpaceContext: (userId: string, spaceId: string) => (members.has(userId) ? space(userId, spaceId) : undefined),
    events: { append: async () => ({ seq: 1 }) },
    projectTemplates: { projects: () => PLACES, register: () => () => {} },
  } as unknown as Parameters<typeof registerPackage>[0], { now: () => clock.t, setTimer: () => () => {} });
  await pkg.onEnable!();

  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://local");
    const rc = {
      req, res, url, path: url.pathname, method: req.method!,
      get space(): SpaceContext { throw Object.assign(new Error("a phone has no tenant"), { code: "unauthorized" }); },
      json: (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); },
    };
    void pkg.routes!(rc as unknown as RouteRequest).then((handled) => { if (!handled) { res.writeHead(200, { "content-type": "text/html" }); res.end("shell"); } });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const stop = async () => { server.closeAllConnections(); server.close(); await pkg.onDisable!(); };
  closers.push(stop);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const phone = async (method: string, path: string, body?: unknown, token?: string) => {
    const reply = await fetch(base + HOOK + path, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const raw = await reply.text();
    return { status: reply.status, headers: reply.headers, body: (raw ? JSON.parse(raw) : undefined) as Json };
  };
  const owner = async (method: string, path: string, who = 0) => {
    const { id, ownerUserId, spaceId } = PLACES[who]!;
    const url = new URL(`http://local/api/personal-coach${path}`);
    if (method !== "POST") url.searchParams.set("projectId", id);
    let answer: Json = {};
    await pkg.routes!({
      req: {}, res: { setHeader() {} }, url, path: url.pathname, method, space: space(ownerUserId, spaceId),
      body: async () => ({ projectId: id }), json: (_code: number, value: unknown) => { answer = value as Json; },
    } as unknown as RouteRequest);
    return answer;
  };
  const code = async (who = 0): Promise<string> => new URL((await owner("POST", "/rematch/code", who)).link).searchParams.get("c")!;
  const connect = async (who = 0): Promise<string> =>
    (await phone("POST", "/pair", { code: await code(who), device: { name: "iPhone", platform: "ios", appVersion: "1.4.0" } })).body.token;
  const tool = async (name: string, value: Json = {}, who = 0): Promise<Json> => {
    const { id: projectId, spaceId, ownerUserId } = PLACES[who]!;
    const at = { sessionId: "s", spaceId, projectId, cwd: "/tmp" };
    const found = registry.resolve(at).find((one) => one.kind === "tool" && one.name === name)!;
    return JSON.parse((await registry.executor(found.id)!(value as never, { ...at, actorUserId: ownerUserId } as never)).output) as Json;
  };
  const file = (who = 0) => join(dirname(personFile(root, PLACES[who]!.ownerUserId, PLACES[who]!.spaceId, PLACES[who]!.id)), "rematch.json");
  return { root, clock, members, phone, owner, code, connect, tool, file, stop };
}

const legs = (): Json => ({
  name: "Easy legs", difficulty: "beginner", notes: ["Slow on the way down"],
  structure: { format: "fixed_rounds", restBetweenRoundsSec: 60, rounds: [{ steps: [{ exerciseId: "air-squat", reps: 10 }, { exerciseId: "plank-hold", durationSec: 30 }] }] },
});

test("a code connects one phone once; wrong, used and expired codes answer alike", async () => {
  const h = await start();
  const { link } = await h.owner("POST", "/rematch/code");
  assert.match(link, /^rematch:\/\/coach\?v=1&u=https%3A%2F%2Fpolyth\.example&c=[A-Za-z0-9_-]{22}$/);
  const code = new URL(link).searchParams.get("c")!;
  const device = { name: "iPhone", platform: "ios", appVersion: "1.4.0" };
  const first = await h.phone("POST", "/pair", { code, device });
  assert.equal(first.status, 200);
  assert.match(first.body.token, /^rmt_/);
  const used = await h.phone("POST", "/pair", { code, device });
  const wrong = await h.phone("POST", "/pair", { code: "nope", device });
  const late = await h.code();
  h.clock.t += 10 * 60_000;
  const expired = await h.phone("POST", "/pair", { code: late, device });
  for (const one of [used, wrong, expired]) assert.deepEqual([one.status, one.body], [404, { error: "not-found" }]);
  const replaced = await h.code();
  const fresh = await h.code();
  assert.equal((await h.phone("POST", "/pair", { code: replaced, device })).status, 404, "a new code ends the last");
  // Guessing is slowed down, and never keeps the owner out.
  let guess = 0;
  for (let i = 0; i < 12; i++) guess = (await h.phone("POST", "/pair", { code: `x${i}`, device })).status;
  assert.equal(guess, 429);
  assert.equal((await h.phone("POST", "/pair", { code: fresh, device })).status, 200);
});

test("without a public https address no code is made", async () => {
  const h = await start({ origin: null });
  await assert.rejects(() => h.owner("POST", "/rematch/code"), (cause: Error & { code?: string }) => cause.code === "unavailable");
});

test("the token is kept only as a hash, in a private file, and is never shown again or logged", async (t) => {
  const said: string[] = [];
  for (const level of ["log", "warn", "error"] as const) t.mock.method(console, level, (...args: unknown[]) => { said.push(args.join(" ")); });
  const h = await start();
  const token = await h.connect();
  await h.phone("POST", "/sync", contract(), token);
  assert.equal(readFileSync(h.file(), "utf8").includes(token), false);
  assert.equal(statSync(h.file()).mode & 0o777, 0o600);
  const seen = JSON.stringify([await h.owner("GET", "/rematch"), await h.tool("coach_rematch_read")]);
  assert.doesNotMatch(seen, /rmt_|tokenHash/);
  writeFileSync(h.file(), "{broken");
  const broken = await h.phone("POST", "/sync", contract(), token);
  assert.equal(broken.status, 503, "a file that cannot be read is no reason for the phone to forget its token");
  assert.equal(readFileSync(h.file(), "utf8"), "{broken", "and it is not overwritten");
  assert.equal(said.some((line) => line.includes(token)), false);
});

test("every end of a connection is a 401: disconnected on either side, a removed person, a reset, a made-up token", async () => {
  const h = await start();
  const gone = async (token?: string) => {
    const reply = await h.phone("POST", "/sync", contract(), token);
    assert.deepEqual([reply.status, reply.body], [401, { error: "unauthorized" }]);
  };
  await gone();
  await gone(`rmt_${"x".repeat(43)}`);
  const byOwner = await h.connect();
  const { devices } = await h.owner("GET", "/rematch");
  assert.deepEqual((await h.owner("DELETE", `/rematch/devices/${devices[0].id}`)).devices, []);
  await gone(byOwner);
  const byPhone = await h.connect();
  assert.equal((await h.phone("DELETE", "/device", undefined, byPhone)).status, 204);
  await gone(byPhone);
  const reset = await h.connect();
  await h.phone("POST", "/sync", contract(), reset);
  await h.owner("POST", "/reset");
  assert.equal(existsSync(h.file()), false, "a reset erases what the phone sent");
  await gone(reset);
  const removed = await h.connect();
  h.members.delete("alice");
  await gone(removed);
});

test("a token reaches its own project only, and still works after a restart", async () => {
  const h = await start();
  const [a, b] = [await h.connect(0), await h.connect(1)];
  await h.phone("POST", "/sync", contract(), a);
  await h.tool("coach_rematch_publish", legs());
  assert.equal((await h.tool("coach_rematch_read", {}, 1)).receivedAt, undefined, "the other person's coach sees nothing of it");
  const other = await h.phone("POST", "/sync", { ...contract(), stats: undefined, catalog: undefined }, b);
  assert.deepEqual([other.body.workouts, other.body.needCatalog], [[], true]);
  await assert.rejects(() => h.owner("DELETE", `/rematch/devices/${JSON.parse(readFileSync(h.file(0), "utf8")).devices[0].id}`, 1), /not connected/);
  await h.stop();
  const again = await start({ root: h.root });
  assert.equal((await again.phone("POST", "/sync", contract(), a)).body.workouts.length, 1);
});

test("stats: a retry is taken again, an older snapshot is not, and a download leaves them", async () => {
  const h = await start();
  const token = await h.connect();
  const first = contract();
  assert.deepEqual((await h.phone("POST", "/sync", first, token)).body, { accepted: true, seq: first.seq, needCatalog: false, workouts: [], withdrawn: [] });
  assert.equal((await h.phone("POST", "/sync", first, token)).body.accepted, true);
  const older = contract();
  older.seq -= 1;
  older.stats.sessions = [];
  const late = (await h.phone("POST", "/sync", older, token)).body;
  assert.deepEqual([late.accepted, late.seq], [false, first.seq]);
  assert.equal((await h.tool("coach_rematch_read", { section: "sessions" })).total, 2);
  const download = (await h.phone("POST", "/sync", { ...first, seq: first.seq + 5, stats: undefined, catalog: undefined }, token)).body;
  assert.deepEqual([download.accepted, download.seq, download.needCatalog], [true, first.seq, false]);
  assert.equal((await h.phone("POST", "/sync", { ...first, catalog: undefined, app: { version: "1.5.0", catalogVersion: "next" } }, token)).body.needCatalog, true);
  const unshared = contract();
  unshared.seq += 9;
  delete unshared.stats.health;
  await h.phone("POST", "/sync", unshared, token);
  assert.match((await h.tool("coach_rematch_read", { section: "health" })).health, /not shared/, "turning health off removes what was held");
});

// Drop a body the app really sent into test/fixtures/rematch-sync.<name>.json: it is checked here like the contract's own.
for (const name of readdirSync(FIXTURES).filter((one) => /^rematch-sync\..+\.json$/.test(one))) {
  test(`fixture ${name}: nothing of it is lost`, async () => {
    const h = await start();
    const body = JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as Json;
    const reply = await h.phone("POST", "/sync", body, await h.connect());
    assert.equal(reply.status, 200);
    assert.deepEqual([reply.body.accepted, reply.body.seq, reply.body.needCatalog], [true, body.stats ? body.seq : 0, !body.catalog]);
    const held = JSON.parse(readFileSync(h.file(), "utf8")) as Json;
    if (body.stats) {
      assert.equal(held.snapshot.stats.skipped, 0);
      const bare = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, one) => ((key === "kcal" || key === "note" || key === "feedback") && one === null ? undefined : one)));
      const { skipped: _skipped, ...stats } = held.snapshot.stats;
      assert.deepEqual(bare(stats), bare(body.stats));
    }
    if (body.catalog) assert.deepEqual({ formats: held.catalog.formats, exercises: held.catalog.exercises }, body.catalog);
  });
}

test("bodies: too large, not JSON, no envelope; one odd row costs only itself", async () => {
  const h = await start();
  const token = await h.connect();
  assert.equal((await h.phone("POST", "/sync", "x".repeat(512 * 1024 + 1), token)).status, 413);
  assert.equal((await h.phone("POST", "/sync", "{", token)).status, 400);
  assert.equal((await h.phone("POST", "/sync", { ...contract(), seq: "1" }, token)).status, 400);
  assert.equal((await h.phone("GET", "/sync", undefined, token)).status, 405);
  assert.equal((await h.phone("POST", "/other", {}, token)).status, 404, "never the app shell");
  const odd = contract();
  odd.stats.sessions.push({ id: "broken" });
  odd.futureField = { any: 1 };
  assert.equal((await h.phone("POST", "/sync", odd, token)).body.accepted, true);
  const read = await h.tool("coach_rematch_read", { section: "sessions" });
  assert.deepEqual([read.total, read.unreadableRows], [2, 1]);
  let last = await h.phone("POST", "/sync", contract(), token);
  for (let i = 0; i < 30 && last.status === 200; i++) last = await h.phone("POST", "/sync", contract(), token);
  assert.deepEqual([last.status, last.headers.get("retry-after")], [429, "60"]);
  h.clock.t += 60_000;
  assert.equal((await h.phone("POST", "/sync", contract(), token)).status, 200);
});

test("a workout is sent until the phone reports it, again when it changes, and a withdrawn one until it is put away", async () => {
  const h = await start();
  const token = await h.connect();
  const sync = async (coachWorkouts: Json[] = []) => (await h.phone("POST", "/sync", { ...contract(), seq: h.clock.t += 1, coachWorkouts }, token)).body;
  await sync();
  const { id } = (await h.tool("coach_rematch_publish", legs())).published;
  assert.match(id, /^coach-/);
  const [sent] = (await sync()).workouts;
  assert.deepEqual([sent.id, sent.revision, sent.description, sent.suggestedDay, sent.structure.rounds[0].roundNumber], [id, 1, "", null, 1]);
  assert.equal((await sync()).workouts.length, 1, "not reported yet");
  assert.deepEqual((await sync([{ id, revision: 1, state: "installed" }])).workouts, []);

  await h.tool("coach_rematch_publish", { ...legs(), id, name: "Easier legs" });
  assert.equal((await sync([{ id, revision: 1, state: "installed" }])).workouts[0].revision, 2);
  assert.deepEqual((await sync([{ id, revision: 2, state: "rejected", error: "Unknown movement" }])).workouts, []);
  const [rejected] = (await h.tool("coach_rematch_read", { section: "published" })).published;
  assert.deepEqual([rejected.state, rejected.rejectedBecause], ["rejected", "Unknown movement"]);
  await h.tool("coach_rematch_publish", { ...legs(), id });
  assert.equal((await sync([{ id, revision: 2, state: "rejected" }])).workouts[0].revision, 3);

  await h.tool("coach_rematch_withdraw", { id });
  assert.deepEqual((await sync([{ id, revision: 3, state: "installed" }])).withdrawn, [id]);
  assert.deepEqual((await sync()).withdrawn, [id], "until it is reported");
  const after = await sync([{ id, revision: 3, state: "archived" }]);
  assert.deepEqual([after.withdrawn, after.workouts], [[], []]);
  assert.deepEqual((await sync()).withdrawn, []);
  await assert.rejects(() => h.tool("coach_rematch_publish", { ...legs(), id }), /withdrawn/);

  // Taken back before any phone had it: nothing is owed.
  const unseen = (await h.tool("coach_rematch_publish", legs())).published.id;
  await h.tool("coach_rematch_withdraw", { id: unseen });
  assert.deepEqual((await sync()).withdrawn, []);

  const mine = (await h.tool("coach_rematch_publish", legs())).published.id;
  await sync();
  await sync([{ id: mine, revision: 1, state: "archived" }]);
  assert.deepEqual((await sync()).workouts, [], "what the person put away does not come back");
  for (let i = 0; i < 20; i++) await h.tool("coach_rematch_publish", legs());
  await assert.rejects(() => h.tool("coach_rematch_publish", legs()), /already has 20/);
  assert.equal((await sync()).workouts.length, 20);
});

test("a draft that breaks a rule is refused with every problem named", async () => {
  const h = await start();
  await assert.rejects(() => h.tool("coach_rematch_publish", legs()), /not connected/);
  const token = await h.connect();
  await assert.rejects(() => h.tool("coach_rematch_publish", legs()), /not sent its statistics/);
  await h.phone("POST", "/sync", contract(), token);
  const refused = async (change: (draft: Json) => void, ...expected: RegExp[]) => {
    const draft = legs();
    change(draft);
    await assert.rejects(() => h.tool("coach_rematch_publish", draft), (cause: Error) => { for (const one of expected) assert.match(cause.message, one); return true; });
  };
  const as = (format: string, more: Json = {}) => (draft: Json) => { draft.structure = { ...draft.structure, format, ...more }; };
  await refused((draft) => { draft.name = " "; draft.structure.rounds[0].steps[0].exerciseId = "moon-walk"; }, /name is required/, /rounds\[0\]\.steps\[0\]\.exerciseId "moon-walk" is not in the app's catalogue/);
  await refused((draft) => { draft.structure.rounds[0].steps[0] = { exerciseId: "air-squat" }; }, /steps\[0\] needs reps or durationSec/);
  await refused((draft) => { draft.structure.rounds[0].steps[0].durationSec = 5; }, /both reps and durationSec/);
  await refused((draft) => { draft.structure.rounds = []; }, /1 to 60 rounds/);
  await refused((draft) => { draft.suggestedDay = "2026-02-30"; }, /real day/);
  await refused(as("ladder"), /at least 2 rounds/);
  await refused(as("amrap"), /timeCapSec is required/);
  await refused(as("intervals"), /intervalWorkSec is required/, /intervalRounds is required/);
  await refused(as("tabata"), /intervalWorkSec is required/);
  await refused(as("emom"), /intervalRounds is required/);
  await refused(as("death_by"), /steps\[1\] needs a starting number of reps/);
  await refused(as("murph"), /format must be one of/);
  const timed = legs();
  timed.structure = { format: "tabata", intervalWorkSec: 20, rounds: [{ steps: [{ exerciseId: "air-squat" }] }] };
  assert.equal((await h.tool("coach_rematch_publish", timed)).published.revision, 1);
});

test("no workout is sent while everything rests for health", async () => {
  const h = await start();
  await h.phone("POST", "/sync", contract(), await h.connect());
  await h.owner("GET", "/settings");
  const { createCoachStore } = await import("../src/index.ts");
  const store = createCoachStore(join(dirname(h.file()), "coach.db"));
  store.createRoutine({ title: "Morning", cadence: { kind: "daily" } } as never);
  store.close();
  await h.tool("coach_hold_practice", { scope: "until_better", reason: "sore knee" });
  await assert.rejects(() => h.tool("coach_rematch_publish", legs()), /Every practice rests until/);
  assert.equal((await h.tool("coach_rematch_read", { section: "published" })).published.length, 0);
});

test("reading says how old the data is and shows pain reports; the catalogue filters", async () => {
  const h = await start();
  assert.match((await h.tool("coach_rematch_read")).note, /Settings → REMATCH app → Connect/);
  await h.phone("POST", "/sync", contract(), await h.connect());
  h.clock.t += 4 * 86_400_000;
  const read = await h.tool("coach_rematch_read");
  assert.deepEqual([read.age, read.health, read.profile.limits, read.painReports[0].note], ["4 days", "shared", ["Neck: go easy"], "Left knee, last round"]);
  assert.match(read.stale, /3 days/);
  const ids = async (value: Json) => (await h.tool("coach_rematch_catalog", value)).exercises.map((one: Json) => one.id);
  assert.deepEqual(await ids({ query: "push" }), ["wall-push-up", "push-up"]);
  assert.deepEqual(await ids({ muscle: "glutes", equipment: "bodyweight" }), ["air-squat"]);
});

test("the app's second call, reports without stats, settles what the first one brought, also for an id it never had", async () => {
  const h = await start();
  const token = await h.connect();
  const body = JSON.parse(readFileSync(join(FIXTURES, "rematch-sync.app.json"), "utf8")) as Json;
  const { stats: _stats, catalog: _catalog, ...bare } = body;
  const report = async (seq: number, coachWorkouts: Json[]) => (await h.phone("POST", "/sync", { ...bare, seq, coachWorkouts }, token)).body;
  await h.phone("POST", "/sync", body, token);
  const { id } = (await h.tool("coach_rematch_publish", legs())).published;
  await h.tool("coach_rematch_publish", { ...legs(), id });
  assert.equal((await h.phone("POST", "/sync", { ...body, seq: body.seq + 1 }, token)).body.workouts.length, 1);
  await h.tool("coach_rematch_withdraw", { id });
  const settled = await report(body.seq + 1, [{ id, revision: 1, state: "archived" }]);
  assert.deepEqual(settled, { accepted: true, seq: body.seq + 1, needCatalog: false, workouts: [], withdrawn: [] });
  assert.deepEqual((await report(body.seq + 2, [])).withdrawn, []);
  assert.equal((await h.tool("coach_rematch_read", { section: "sessions" })).total, body.stats.sessions.length, "the statistics stay");
});
