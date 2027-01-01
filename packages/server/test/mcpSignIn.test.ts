// Signing in to MCP servers, over real HTTP against a local service: what
// Polyth asks for, who may finish an attempt, where access is kept and when
// it ends.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { http, signInHost } from "./support/signInHost.ts";

const settled = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check());
};

test("a server that refuses strangers works after a sign-in, and no list or snapshot carries the access", async (t) => {
  const { f, mcp, service, admin, open, changed } = await signInHost(t);
  const row = await mcp.create(admin, { name: "tracker", transport: http(service.url) });

  const refused = await mcp.test(admin, row.id);
  assert.deepEqual([refused.ok, refused.reason], [false, "sign-in"]);

  const start = open(await mcp.signIn(admin, row.id, { locale: "uk" }));
  const page = new URL(start.url);
  assert.equal(page.origin + page.pathname, `${service.origin}/authorize`);
  assert.equal(page.searchParams.get("redirect_uri"), "https://polyth.example/api/mcp/oauth/callback");
  assert.equal(page.searchParams.get("code_challenge_method"), "S256");
  assert.equal(page.searchParams.get("resource"), service.url);
  assert.equal(page.searchParams.get("scope"), "read");
  assert.equal(mcp.signInStatus(admin, start.flowId).state, "waiting");
  const registration = JSON.parse(service.requests("/register")[0]!.body) as Record<string, unknown>;
  assert.equal(registration.client_name, "Polyth");
  assert.doesNotMatch(JSON.stringify(registration), /Adam|usr_admin|spc_home/, "a service learns nothing about the person");

  const before = changed.length;
  const back = await service.answer(start.url);
  assert.deepEqual(await mcp.signInCallback("usr_admin", back.search, false), {
    state: "done", locale: "uk", server: "tracker", service: new URL(service.url).host,
  });
  assert.equal(mcp.signInStatus(admin, start.flowId).state, "done");
  await settled(() => changed.length > before);

  const signedIn = mcp.list(admin)[0]!;
  assert.deepEqual([signedIn.status, signedIn.signIn?.state, signedIn.inspection], ["starting", "active", undefined]);
  const checked = await mcp.test(admin, row.id);
  assert.deepEqual([checked.ok, checked.tools.map((tool) => tool.name)], [true, ["whoami"]]);
  assert.equal(mcp.list(admin)[0]!.status, "connected");
  const called = await mcp.call(f.system(), row.id, "prj_one", { toolName: "whoami", arguments: {}, sessionId: "ses_1", cwd: "/tmp" });
  assert.equal(JSON.stringify(called).includes("test account"), true);

  const access = service.given[0]!;
  const member = f.ctx("usr_member");
  const shown = [mcp.list(admin), mcp.list(admin, "prj_one"), mcp.list(member), mcp.tools(admin, row.id), mcp.signInStatus(admin, start.flowId), start];
  const projection = mcp.projection(f.system(), "prj_one");
  for (const value of [...shown, projection.servers, projection.secretsFor(row.id)]) {
    assert.doesNotMatch(JSON.stringify(value), new RegExp(`${access.access}|${access.refresh}`));
  }
  const file = (name: string): string => join(admin.storageDir, name);
  assert.equal(readFileSync(file("mcp-oauth.json"), "utf8").includes(access.refresh), true);
  assert.equal(statSync(file("mcp-oauth.json")).mode & 0o777, 0o600);
  assert.equal(readFileSync(file("mcp.json"), "utf8").includes(access.access), false);
});

test("only Space admins sign a Space server in or out, and an attempt is its own person's", async (t) => {
  const { f, mcp, service, admin, open } = await signInHost(t);
  const row = await mcp.create(admin, { name: "tracker", transport: http(service.url) });
  const member = f.ctx("usr_member");
  await assert.rejects(mcp.signIn(member, row.id, {}), { code: "forbidden" });
  await assert.rejects(mcp.signIn(f.system(), row.id, {}), { code: "forbidden" }, "an agent's turn is not a person");
  await assert.rejects(mcp.signIn(admin, "no-such-server", {}), { code: "not-found" });
  await assert.rejects(mcp.signIn(admin, row.id, {}, "prj_work"), { code: "not-found" }, "another Space's project");

  const start = open(await mcp.signIn(admin, row.id, {}));
  const back = (await service.answer(start.url)).search;
  for (const other of [member, f.ctx("usr_admin", "spc_work")]) {
    assert.throws(() => mcp.signInStatus(other, start.flowId), { code: "not-found" });
    await assert.rejects(async () => mcp.finishSignIn(other, start.flowId, back), { code: "not-found" });
    mcp.cancelSignIn(other, start.flowId);
  }
  assert.equal(mcp.signInStatus(admin, start.flowId).state, "waiting");

  // The browser that comes back belongs to somebody else here: they would be
  // giving their own account at the service away.
  assert.deepEqual(await mcp.signInCallback("usr_member", back, true), { state: "other-account", locale: "en" });
  assert.deepEqual(await mcp.signInCallback("usr_admin", "?code=x&state=guess", true), { state: "unknown" });
  // Nobody is signed in to Polyth in that browser: it has to say yes first.
  const asked = await mcp.signInCallback(undefined, back, false);
  assert.deepEqual([asked.state, asked.userId], ["confirm", "usr_admin"]);
  assert.equal(service.requests("/token").length, 0, "nothing was redeemed on the way");
  assert.equal((await mcp.signInCallback(undefined, back, true)).state, "done");
  assert.equal((await mcp.signInCallback(undefined, back, true)).state, "done", "a reload repeats the answer, not the exchange");
  assert.equal(service.requests("/token").length, 1);

  await assert.rejects(mcp.signOut(member, row.id), { code: "forbidden" });
  assert.equal(mcp.list(member)[0]!.signIn?.state, "active");
});

test("a declined, foreign or failed answer connects nothing and says why", async (t) => {
  const { mcp, service, admin, open } = await signInHost(t);
  const row = await mcp.create(admin, { name: "tracker", transport: http(service.url) });

  const declined = open(await mcp.signIn(admin, row.id, {}));
  const no = await mcp.signInCallback("usr_admin", (await service.answer(declined.url, "deny")).search, false);
  assert.equal(no.state, "declined");
  assert.equal(mcp.signInStatus(admin, declined.flowId).state, "failed");

  // RFC 9207: an answer that names another service, and a promised name that is missing.
  const mixed = open(await mcp.signIn(admin, row.id, {}));
  const elsewhere = await service.answer(mixed.url);
  elsewhere.searchParams.set("iss", "https://other.example");
  assert.match((await mcp.signInCallback("usr_admin", elsewhere.search, false)).message!, /another sign-in service/);
  service.settings.serviceDocument = { authorization_response_iss_parameter_supported: true };
  const nameless = open(await mcp.signIn(admin, row.id, {}));
  assert.match((await mcp.signInCallback("usr_admin", (await service.answer(nameless.url)).search, false)).message!, /another sign-in service/);
  assert.equal(service.requests("/token").length, 0);

  const named = open(await mcp.signIn(admin, row.id, {}));
  const good = await service.answer(named.url);
  const code = good.searchParams.get("code")!;
  good.searchParams.set("iss", service.origin);
  good.searchParams.set("code", "stolen-or-stale");
  const failed = await mcp.signInCallback("usr_admin", good.search, false);
  assert.match(failed.message!, /refused the sign-in: invalid_grant/);
  assert.doesNotMatch(failed.message!, new RegExp(`stolen-or-stale|${code}`));
  assert.equal(mcp.list(admin)[0]!.signIn, undefined);
});

test("the address can be pasted by the person who began, and a newer attempt replaces an older one", async (t) => {
  const { mcp, service, admin, open } = await signInHost(t);
  const row = await mcp.create(admin, { name: "tracker", transport: http(service.url) });
  const first = open(await mcp.signIn(admin, row.id, {}));
  const start = open(await mcp.signIn(admin, row.id, {}));
  assert.throws(() => mcp.signInStatus(admin, first.flowId), { code: "not-found" });

  await assert.rejects(mcp.finishSignIn(admin, start.flowId, "https://polyth.example/"), { code: "invalid-input" });
  await assert.rejects(mcp.finishSignIn(admin, start.flowId, "http://127.0.0.1/cb?code=abc&state=other"), { code: "invalid-input" });
  const back = await service.answer(start.url);
  assert.equal((await mcp.finishSignIn(admin, start.flowId, `  ${back.toString()}\n`)).state, "done");
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "active");

  // The registration proved itself, so the next sign-in uses it again.
  const registrations = service.requests("/register").length;
  open(await mcp.signIn(admin, row.id, {}));
  assert.equal(service.requests("/register").length, registrations);

  const canceled = open(await mcp.signIn(admin, row.id, {}));
  mcp.cancelSignIn(admin, canceled.flowId);
  assert.equal((await mcp.signInCallback("usr_admin", (await service.answer(canceled.url)).search, false)).state, "unknown");
});

test("losing the role, or the server changing, before the browser is back keeps the access out", async (t) => {
  const { f, mcp, service, admin, open, whenFinishing } = await signInHost(t);
  const row = await mcp.create(admin, { name: "tracker", transport: http(service.url) });
  const finish = async (start: { url: string }) => mcp.signInCallback("usr_admin", (await service.answer(start.url)).search, false);

  const demoted = open(await mcp.signIn(admin, row.id, {}));
  whenFinishing((space) => ({ ...space, role: "member" }));
  assert.equal((await finish(demoted)).state, "failed");
  const removed = open(await mcp.signIn(admin, row.id, {}));
  whenFinishing(() => { throw Object.assign(new Error("space not found"), { code: "not-found" }); });
  assert.equal((await finish(removed)).state, "failed");
  whenFinishing((space) => space);

  const moved = open(await mcp.signIn(admin, row.id, {}));
  const current = mcp.list(admin)[0]!;
  await mcp.update(admin, row.id, { transport: http("https://elsewhere.example/mcp") }, current.revision);
  assert.match((await finish(moved)).message!, /server changed/);
  assert.equal(mcp.list(admin)[0]!.signIn, undefined);
  assert.equal(JSON.stringify(mcp.projection(f.system(), "prj_one").servers).includes("elsewhere.example"), true);
});

test("access is renewed once for everybody who needs it, and only a real end asks for a new sign-in", async (t) => {
  const { f, mcp, service, admin, signIn } = await signInHost(t);
  const row = await mcp.create(admin, { name: "tracker", transport: http(service.url) });
  service.settings.expiresIn = 30;
  await signIn(row.id);
  const grant = JSON.parse(readFileSync(join(admin.storageDir, "mcp-oauth.json"), "utf8")).grants[row.id].id as string;
  const claims = { spaceId: "spc_home", serverId: row.id, grantId: grant };
  const target = await mcp.relayTarget(f.system(), claims);

  // About to end: ten requests at once cost one renewal, and the service
  // accepts a renewal token only once.
  const bearers = await Promise.all(Array.from({ length: 10 }, () => target.access()));
  assert.equal(new Set(bearers).size, 1);
  assert.equal(service.refreshes(), 1);
  assert.equal(bearers[0], service.given[1]!.access);

  // The service is away: access that still has time left keeps working.
  service.settings.tokensDown = true;
  assert.equal(await target.access(), service.given[1]!.access);
  // Refused and not renewable just now is a fault, not an ended sign-in.
  await assert.rejects(target.access(service.given[1]!.access), { code: "unavailable" });
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "active");

  // Refused, then renewed: the check goes through without the person.
  service.settings.tokensDown = false;
  service.settings.expiresIn = 3_600;
  assert.equal((await mcp.test(admin, row.id)).ok, true);
  service.expire();
  assert.equal((await mcp.test(admin, row.id)).ok, true);
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "active");

  service.end();
  const over = await mcp.test(admin, row.id);
  assert.deepEqual([over.ok, over.reason], [false, "sign-in"]);
  const listed = mcp.list(admin)[0]!;
  assert.deepEqual([listed.status, listed.signIn?.state], ["error", "renew"]);
  const asked = service.refreshes();
  assert.equal((await mcp.test(admin, row.id)).reason, "sign-in");
  assert.equal(service.refreshes(), asked, "an ended sign-in is not asked about again and again");

  await signIn(row.id);
  assert.equal((await mcp.test(admin, row.id)).ok, true);
});

test("access ends with the server, its address, a key or a sign-out, and the service is told", async (t) => {
  const { f, mcp, service, admin, signIn } = await signInHost(t);
  const stored = (): string[] => {
    const file = join(admin.storageDir, "mcp-oauth.json");
    return existsSync(file) ? Object.keys(JSON.parse(readFileSync(file, "utf8")).grants) : [];
  };
  const fresh = async (projectId?: string) => {
    const row = await mcp.create(admin, { name: "tracker", transport: http(service.url, ["Authorization"]) }, projectId);
    await signIn(row.id, projectId ? { projectId } : {});
    assert.deepEqual(stored(), [row.id]);
    return mcp.list(admin, projectId).find((entry) => entry.id === row.id)!;
  };

  const out = await fresh();
  const after = await mcp.signOut(admin, out.id);
  assert.deepEqual([after.signIn, after.inspection, stored()], [undefined, undefined, []]);
  await settled(() => service.requests("/revoke").length === 1);
  assert.equal((await mcp.test(admin, out.id)).reason, "sign-in");
  await mcp.remove(admin, out.id);

  const addressed = await fresh();
  await mcp.update(admin, addressed.id, { name: "renamed" }, addressed.revision);
  assert.deepEqual(stored(), [addressed.id], "a new name changes nothing about the access");
  await mcp.update(admin, addressed.id, { transport: http(`${service.origin}/other`) }, addressed.revision + 1);
  assert.deepEqual(stored(), []);
  await mcp.remove(admin, addressed.id);

  const keyed = await fresh();
  const withKey = await mcp.update(admin, keyed.id, { secrets: { Authorization: "Bearer typed-key" } }, keyed.revision);
  assert.deepEqual([withKey.signIn, stored()], [undefined, []]);
  await assert.rejects(mcp.signIn(admin, keyed.id, {}), { code: "conflict" });
  await mcp.remove(admin, keyed.id);

  const removed = await fresh();
  await mcp.remove(admin, removed.id);
  assert.deepEqual(stored(), []);

  await fresh("prj_one");
  mcp.removeProject(admin, "prj_one");
  assert.deepEqual(stored(), []);
  assert.deepEqual(mcp.projection(f.system(), "prj_one").servers, []);
});

test("a project's copy of a Space server shares the Space's access until it has its own", async (t) => {
  const { mcp, service, admin, signIn } = await signInHost(t);
  const shared = await mcp.create(admin, { name: "tracker", transport: http(service.url) });
  await signIn(shared.id);
  assert.equal((await mcp.test(admin, shared.id)).ok, true);
  assert.equal(mcp.list(admin, "prj_one")[0]!.status, "connected", "the Space's check answers for its projects");

  const copy = await mcp.override(admin, shared.id, "prj_one", true);
  assert.deepEqual([copy.scope, copy.signIn?.state, copy.signIn?.inherited], ["project", "active", true]);
  assert.equal((await mcp.test(admin, copy.id, "prj_one")).ok, true);

  await signIn(copy.id, { projectId: "prj_one" });
  assert.equal(mcp.list(admin, "prj_one")[0]!.signIn?.inherited, undefined);
  await mcp.signOut(admin, copy.id, "prj_one");
  assert.equal(mcp.list(admin, "prj_one")[0]!.signIn?.inherited, true, "signing the copy out leaves the Space's access");
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "active");
});

test("a personal server's access stays in its owner's vault and private chats", async (t) => {
  const { f, mcp, service, signIn } = await signInHost(t);
  const owner = f.ctx("usr_owner");
  const row = await mcp.createPersonal(owner, { name: "diary", transport: http(service.url) });
  await assert.rejects(mcp.signInPersonal(f.ctx("usr_member"), row.id, {}), { code: "not-found" });
  await signIn(row.id, { space: owner, personal: true });
  assert.equal(mcp.listPersonal(owner)[0]!.signIn?.state, "active");
  assert.equal((await mcp.testPersonal(owner, row.id)).ok, true);
  assert.equal(existsSync(join(owner.storageDir, "mcp-oauth.json")), false, "not in the Space's files");
  assert.equal(mcp.list(f.ctx("usr_member"), "prj_one").length, 0);

  const chat = await f.sessionsFor(owner).create({ projectId: "prj_one" });
  const given = mcp.projection(f.system(), "prj_one", chat.id);
  const bearer = given.secretsFor(row.id).Authorization!;
  const claims = JSON.parse(Buffer.from(bearer.slice("Bearer pmr_".length).split(".")[0]!, "base64url").toString("utf8")) as string[];
  const [spaceId, serverId, grantId, projectId, userId, sessionId] = claims as [string, string, string, string, string, string];
  const target = () => mcp.relayTarget(f.system(), { spaceId, serverId, grantId, projectId, userId, sessionId });
  assert.equal(await (await target()).access(), service.given[0]!.access);
  // Shared while the harness still runs: its bearer ends at once.
  await f.sharing.update(owner, chat.id, { visibility: "space" });
  await assert.rejects(target(), { code: "not-found" });
  await f.sharing.update(owner, chat.id, { visibility: "private" });
  await target();

  assert.equal((await mcp.signOutPersonal(owner, row.id)).signIn, undefined);
  await assert.rejects(target(), { code: "not-found" });
});

test("a service without open registration takes an app the person made there", async (t) => {
  const { mcp, service, admin, open } = await signInHost(t);
  service.settings.registration = false;
  const row = await mcp.create(admin, { name: "tracker", transport: http(service.url) });
  const needed = await mcp.signIn(admin, row.id, {});
  assert.equal(needed.state, "client-needed");
  assert.equal(needed.redirectUri, "https://polyth.example/api/mcp/oauth/callback");

  await assert.rejects(mcp.signIn(admin, row.id, { client: { id: "has a space" } }), { code: "invalid-input" });
  service.clients.set("made-by-hand", { redirect: needed.redirectUri, secret: "app-secret" });
  const typed = open(await mcp.signIn(admin, row.id, { client: { id: "made-by-hand", secret: "app-secret" } }));
  assert.doesNotMatch(JSON.stringify(typed), /app-secret/);
  assert.equal((await mcp.signInCallback("usr_admin", (await service.answer(typed.url)).search, false)).state, "done");
  assert.equal((await mcp.test(admin, row.id)).ok, true);
  // Typed once: the next sign-in finds it.
  assert.equal((await mcp.signIn(admin, row.id, {})).state, "open");
});
