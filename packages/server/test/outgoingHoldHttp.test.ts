// The routes of the ten seconds before anything leaves a matter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { SessionService } from "@polyth/contracts";
import { createHttpHandler } from "../src/http.ts";
import { testTenancy, tmpDataDir } from "./support/spaces.ts";

test("once holds, stop and cancel answer with what is true, and another Space reaches none of it", async (t) => {
  const calls: unknown[][] = [];
  let outgoing = true;
  let released = false;
  const base = {
    list: async () => [], sync: async () => [],
    replyPermission: async (...args: unknown[]) => { calls.push(["reply", ...args.slice(0, 3)]); },
    holdPermission: async (sessionId: string, requestId: string, action: string, _person: unknown, options?: { revision?: number }) => {
      calls.push([action, sessionId, requestId]);
      if (options?.revision === 1) throw Object.assign(new Error("changed"), { code: "changed" });
      if (action === "start") return outgoing ? { state: "held", until: 42 } : undefined;
      if (released) throw Object.assign(new Error("too late"), { code: "already-released" });
      return action === "stop" ? { state: "held", until: null } : { state: "open" };
    },
    editPermissionInput: async (sessionId: string, requestId: string, edit: unknown) => {
      calls.push(["edit", sessionId, requestId, edit]);
      return { requestId, tool: "mail_send", input: { body: "mine" }, revision: 2 };
    },
    revisePermission: async (...args: unknown[]) => { calls.push(["revise", ...args.slice(0, 3)]); },
    permissionInput: async (_sessionId: string, requestId: string, _person: unknown, options?: { again?: boolean }) => ({
      requestId, tool: "mail_send", input: { body: "whole" }, about: options?.again ? { subject: "Offer" } : { failed: true },
    }),
  } as unknown as SessionService;
  const tenancy = await testTenancy({ sessions: () => base });
  tenancy.sessionOwners.own("mine", tenancy.defaultContext.spaceId);
  tenancy.sessionOwners.own("theirs", tenancy.addSpace("Other").spaceId);
  const handler = createHttpHandler({
    spaces: tenancy.gateway, runtimes: {} as never, capabilities: () => [], webDist: tmpDataDir(), version: "test", routes: [],
  });
  const server = createServer((req, res) => void handler(req, res, {
    kind: "public-http", listenerId: "public", loopback: true, secure: false,
  } as never));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const ask = async (path: string, body?: object) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/sessions/${path}`, body
      ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {});
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  assert.deepEqual(await ask("mine/permission/r1", { reply: "once" }), { status: 200, body: { ok: true, state: "held", until: 42 } });
  assert.deepEqual(calls, [["start", "mine", "r1"]], "it was not answered");
  assert.deepEqual((await ask("mine/permissions/r1/hold", { action: "stop" })).body, { state: "held", until: null });
  assert.deepEqual((await ask("mine/permissions/r1/hold", { action: "cancel" })).body, { state: "open" });
  assert.equal((await ask("mine/permissions/r1/hold", { action: "start" })).status, 400);
  assert.deepEqual((await ask("mine/permissions/r1/input")).body, { requestId: "r1", tool: "mail_send", input: { body: "whole" }, about: { failed: true } });
  assert.deepEqual((await ask("mine/permissions/r1/input?again=1")).body.about, { subject: "Offer" });
  released = true;
  const late = await ask("mine/permissions/r1/hold", { action: "cancel" });
  assert.deepEqual([late.status, late.body.error], [409, "already-released"]);

  calls.length = 0;
  await ask("mine/permission/r1", { reply: "reject" });
  outgoing = false;
  await ask("mine/permission/r2", { reply: "always" });
  assert.deepEqual(calls, [["reply", "mine", "r1", "reject"], ["start", "mine", "r2"], ["reply", "mine", "r2", "always"]]);

  calls.length = 0;
  outgoing = true;
  assert.deepEqual((await ask("mine/permissions/r1/input", { input: { body: "mine" } })).body.revision, 2);
  await ask("mine/permissions/r1/input", { version: 0 });
  await ask("mine/permission/r1", { reply: "reject", revise: "Shorter" });
  assert.deepEqual(calls, [
    ["edit", "mine", "r1", { input: { body: "mine" } }], ["edit", "mine", "r1", { version: 0 }], ["revise", "mine", "r1", "Shorter"],
  ]);
  assert.equal((await ask("mine/permissions/r1/input", { input: "text" })).status, 400);
  const stale = await ask("mine/permission/r1", { reply: "once", revision: 1 });
  assert.deepEqual([stale.status, stale.body.error], [409, "changed"]);

  calls.length = 0;
  assert.equal((await ask("theirs/permissions/r1/input", { input: { body: "x" } })).status, 404);
  assert.equal((await ask("theirs/permission/r1", { reply: "reject", revise: "x" })).status, 404);
  assert.equal((await ask("theirs/permissions/r1/hold", { action: "cancel" })).status, 404);
  assert.equal((await ask("theirs/permissions/r1/input")).status, 404);
  assert.equal((await ask("theirs/permissions/r1/input?again=1")).status, 404);
  assert.equal((await ask("theirs/permission/r1", { reply: "once" })).status, 404);
  assert.deepEqual(calls, []);
});
