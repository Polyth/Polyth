// A change to Polyth through the whole HTTP handler: read as the person a turn
// acts for, made by the very request of whoever allows it, and by nobody else.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GUARDRAIL_DEFAULT_GRANTS, type AuthPrincipal, type JsonObject, type RequestIngress, type SettingsAsk, type ToolExecutionContext,
} from "@polyth/contracts";
import { createAuthService } from "../src/auth.ts";
import { createHttpHandler, type HttpHandler } from "../src/http.ts";
import { CORE_REMOTE_ACCESS } from "../src/remotePolicy.ts";
import { readAsPerson, requestAsCaller } from "../src/requestAs.ts";
import { settingsTreeRoute } from "../src/routes/settingsTree.ts";
import { createServerSettingsTree } from "../src/settingsTree/server.ts";
import { testTenancy } from "./support/spaces.ts";

const tenancy = await testTenancy();
const { userId, spaceId } = tenancy.defaultContext;
const ctx = { actorUserId: userId, spaceId, projectId: "p1", sessionId: "s1", cwd: "/" } as ToolExecutionContext;
type Ask = Parameters<Parameters<typeof createServerSettingsTree>[0]["requestPermission"]>[0];

async function fixture(t: test.TestContext, { unattended = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-settings-http-"));
  const state = {
    settings: { loud: false } as JsonObject,
    calls: [] as string[],
    /** What a card waits with, what an unattended run kept, and what was made here. */
    asked: undefined as Ask | undefined,
    kept: undefined as SettingsAsk | undefined,
    made: [] as string[],
  };
  let principal: AuthPrincipal = { kind: "ui-session", sessionId: "browser" } as AuthPrincipal;
  let ingress: RequestIngress = { kind: "public-http", listenerId: "public", loopback: false, secure: false };
  let answered: (verdict: "allow" | "deny") => void = () => {};
  const settings = createServerSettingsTree({
    handler: () => handler,
    personSpace: (user, space) => user ? tenancy.gateway.resolver.forUser(user, space) : undefined,
    isInstanceOwner: () => true,
    requestPermission: (ask) => { state.asked = ask; return new Promise((resolve) => { answered = resolve; }); },
    unattended: () => ({
      keep: (_, ask) => { if (!unattended) return undefined; state.kept = ask; return "It waits."; },
      made: (session, { path }) => { state.made.push(`${session} ${path}`); },
    }),
  });
  settings.areas.add("bell", {
    title: "Bell", about: "How loud it is.",
    documents: [{ get: "/api/bell", fields: { loud: { type: "switch", title: "Loud" } } }],
  });
  const handler: HttpHandler = createHttpHandler({
    spaces: tenancy.gateway, runtimes: {} as never, capabilities: () => [], webDist: dir, version: "test",
    auth: { ...createAuthService({ file: join(dir, "auth.json") }), resolve: () => ({ principal, authenticated: true }), gate: () => null },
    remotePolicies: () => [{ owner: "core", policy: CORE_REMOTE_ACCESS }],
    routes: [settingsTreeRoute(settings.tree), async (rc) => {
      if (rc.path === "/api/allow") {
        const text = state.kept ? await settings.service.allow(rc, state.kept) : await state.asked!.change!.make(requestAsCaller(rc.req)!);
        rc.json(200, { text: text ?? "" });
        return true;
      }
      if (rc.path !== "/api/bell") return false;
      state.calls.push([rc.method, rc.ingress.kind, rc.req.headers.cookie ?? "no cookie"].join(" "));
      if (rc.method === "PUT") state.settings = await rc.body();
      rc.json(200, state.settings);
      return true;
    }],
  });
  const server = createServer((req, res) => void handler(req, res, ingress));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); rmSync(dir, { recursive: true, force: true }); });
  const { port } = server.address() as { port: number };
  return {
    state,
    handler,
    as: (next: { principal?: AuthPrincipal; ingress?: RequestIngress }) => { principal = next.principal ?? principal; ingress = next.ingress ?? ingress; },
    answer: (verdict: "allow" | "deny") => answered(verdict),
    tool: (input: JsonObject, who = ctx) => settings.tool.execute!(input, who) as Promise<{ output: string }>,
    async post(path: string, body: JsonObject = {}) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST", headers: { "content-type": "application/json", cookie: "who=ann" }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as JsonObject };
    },
  };
}

const LOUD = { action: "set", path: "bell/loud", value: "on", why: "Щоб чути" } as const;
const until = async (ready: () => unknown): Promise<void> => { while (!ready()) await new Promise((resolve) => setImmediate(resolve)); };

test("an agent reads as its person, and the change is made by the request that allows it", async (t) => {
  const { state, tool, post, answer } = await fixture(t);
  assert.match((await tool({ action: "read", path: "bell" })).output, /bell\/loud = off/);
  assert.deepEqual(state.calls, ["GET internal no cookie"]);

  const result = tool(LOUD);
  await until(() => state.asked);
  assert.deepEqual(state.asked!.change!.card, { area: "bell", page: "Bell", why: "Щоб чути", rows: [{ title: "Loud", before: false, after: true }] });
  assert.deepEqual(state.settings, { loud: false }, "asking changes nothing");
  assert.deepEqual(state.made, []);
  assert.equal((await post("/api/allow")).status, 200);
  assert.ok(state.calls.includes("PUT public-http who=ann"));
  assert.deepEqual(state.settings, { loud: true });
  assert.deepEqual(state.made, ["s1 bell/loud"], "a request of it kept before waits no longer");
  answer("allow");
  assert.equal((await result).output, "Done. bell/loud = on");

  state.asked = undefined;
  assert.match((await tool(LOUD)).output, /^Nothing to change/);
  assert.equal(state.asked, undefined, "what is already so asks nobody");
});

test("declined, nothing changes and the agent is told to leave it", async (t) => {
  const { state, tool, answer } = await fixture(t);
  const result = tool(LOUD);
  await until(() => state.asked);
  answer("deny");
  assert.match((await result).output, /declined/);
  assert.deepEqual(state.settings, { loud: false });
  assert.deepEqual(state.made, []);
});

test("a run nobody watches keeps its request until the person allows it, as it was shown", async (t) => {
  const { state, tool, post } = await fixture(t, { unattended: true });
  assert.equal((await tool(LOUD)).output, "It waits.");
  assert.equal(state.asked, undefined, "nobody is waited for");
  state.settings = { loud: false, until: "noon" };
  assert.deepEqual(await post("/api/allow"), { status: 200, body: { text: "Done. bell/loud = on" } });
  assert.deepEqual(state.settings, { loud: true, until: "noon" });

  state.kept!.card.rows[0]!.before = true;
  state.settings = { loud: false };
  assert.equal((await post("/api/allow")).status, 409, "it would no longer do what the card said");
  assert.deepEqual(state.settings, { loud: false });
});

test("nobody but a person's own request makes a change", async (t) => {
  const { state, handler, tool, post, as } = await fixture(t, { unattended: true });
  await assert.rejects(tool(LOUD, { ...ctx, actorUserId: undefined }), { code: "forbidden" });
  const read = readAsPerson(handler, { userId, spaceId });
  assert.equal((await read("GET", "/api/bell")).status, 200);
  assert.equal((await read("PUT", "/api/bell", { loud: true })).status, 403);

  // An account or device held to a list of routes: the setting's own rule decides.
  await tool(LOUD);
  as({ principal: { kind: "ui-session", sessionId: "kid", accountGrants: GUARDRAIL_DEFAULT_GRANTS } as AuthPrincipal });
  assert.equal((await post("/api/settings/tree", LOUD)).status, 403);
  // A process on this machine, as an agent's own shell is.
  as({ principal: { kind: "internal-service", serviceId: "cli" }, ingress: { kind: "internal", serviceId: "cli" } });
  assert.equal((await post("/api/settings/tree", LOUD)).status, 403);
  assert.equal((await post("/api/allow")).status, 403);
  assert.deepEqual(state.settings, { loud: false });
});

test("the person's own command needs no card", async (t) => {
  const { state, post } = await fixture(t);
  assert.deepEqual(await post("/api/settings/tree", { path: "bell/loud" }), { status: 200, body: { text: "bell/loud = off\nLoud. It takes on|off." } });
  assert.deepEqual(await post("/api/settings/tree", LOUD), { status: 200, body: { text: "Done. bell/loud = on" } });
  assert.deepEqual(state.settings, { loud: true });
  assert.equal((await post("/api/settings/tree", { ...LOUD, value: "maybe" })).status, 400);
});
