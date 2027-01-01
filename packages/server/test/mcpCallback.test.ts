// The page a browser lands on after signing in at a service, as a browser
// with or without a Polyth session sees it.
import test from "node:test";
import assert from "node:assert/strict";
import { mcpCallbackRoutes } from "../src/routes/mcpCallback.ts";
import { http, serve, signInHost } from "./support/signInHost.ts";

const PATH = "/api/mcp/oauth/callback";

async function callbackHost(t: test.TestContext) {
  const host = await signInHost(t);
  const route = mcpCallbackRoutes({ mcp: host.mcp, personName: (id) => id === "usr_admin" ? "Adam <b>" : undefined });
  const row = await host.mcp.create(host.admin, { name: "tracker", transport: http(host.service.url) });
  const stranger = await serve(t, route);
  const sameBrowser = await serve(t, route, { space: () => host.admin });
  const otherAccount = await serve(t, route, { space: () => host.f.ctx("usr_member") });
  const post = async (origin: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const response = await fetch(origin + PATH, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, ...await response.json() as { state: string; title: string; detail: string; note?: string; button?: string } };
  };
  const begin = async (locale = "en") => {
    const start = host.open(await host.mcp.signIn(host.admin, row.id, { locale }));
    return { ...start, back: (await host.service.answer(start.url)).search };
  };
  return { ...host, row, stranger, sameBrowser, otherAccount, post, begin };
}

test("opening the page is inert: it redeems nothing, repeats nothing and is never stored", async (t) => {
  const { stranger, begin, service, mcp, admin } = await callbackHost(t);
  const start = await begin();
  const response = await fetch(`${stranger}${PATH}${start.back}&x=<script>alert(1)</script>`, { headers: { "accept-language": "uk-UA,uk;q=0.9" } });
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /<html lang="uk"/);
  assert.match(html, /Завершуємо вхід/);
  assert.doesNotMatch(html, /alert\(1\)/);
  assert.equal(html.includes(new URLSearchParams(start.back).get("code")!), false);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const policy = response.headers.get("content-security-policy")!;
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  const nonce = /script-src 'nonce-([^']+)'/.exec(policy)![1]!;
  assert.equal(html.split(`nonce="${nonce}"`).length - 1, 2);
  assert.equal(service.requests("/token").length, 0);
  assert.equal(mcp.signInStatus(admin, start.flowId).state, "waiting");
});

test("the browser of the person who began finishes at once, in the language they use", async (t) => {
  const { sameBrowser, post, begin, mcp, admin } = await callbackHost(t);
  const { back } = await begin("uk");
  const done = await post(sameBrowser, { search: back }, { "sec-fetch-site": "same-origin" });
  assert.deepEqual([done.status, done.state, done.title], [200, "done", "Вхід виконано"]);
  assert.match(done.detail, /tracker/);
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "active");
});

test("a browser Polyth does not know must agree first and is told who gets the access", async (t) => {
  const { stranger, otherAccount, post, begin, service } = await callbackHost(t);
  const { back } = await begin();
  const refused = await post(otherAccount, { search: back, confirm: true });
  assert.equal(refused.state, "other-account");
  assert.doesNotMatch(JSON.stringify(refused), /Adam|tracker/, "another account learns nothing about it");

  const asked = await post(stranger, { search: back });
  assert.equal(asked.state, "confirm");
  assert.match(asked.title, /Connect 127\.0\.0\.1:\d+\?/);
  assert.match(asked.detail, /Adam <b>/, "sent as text; the page sets it as text");
  assert.ok(asked.button);
  assert.equal(service.requests("/token").length, 0);
  assert.equal((await post(stranger, { search: back, confirm: true })).state, "done");
});

test("other sites, old links and plain nonsense get nowhere", async (t) => {
  const { stranger, sameBrowser, post, begin, service } = await callbackHost(t);
  const { back } = await begin();
  for (const site of ["cross-site", "same-site", "none"]) {
    assert.equal((await post(stranger, { search: back, confirm: true }, { "sec-fetch-site": site })).status, 403);
  }
  for (const search of ["", "?state=x&code=y", 7, null, "x".repeat(20_000)]) {
    assert.equal((await post(sameBrowser, { search, confirm: true })).state, "unknown");
  }
  assert.equal(service.requests("/token").length, 0);
  service.settings.tokensDown = true;
  const failed = await post(sameBrowser, { search: back });
  assert.equal(failed.state, "failed");
  assert.match(failed.note!, /HTTP 503/);
});
