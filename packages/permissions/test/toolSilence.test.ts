// How long a command may stay silent, per Space: stored, authorised and
// remembered long enough that a running silence keeps the limit it began with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { toolSilenceMinutesAt } from "@polyth/contracts";
import type { RouteRequest } from "@polyth/contracts";
import { createToolSilenceService } from "../src/index.ts";
import { TOOL_SILENCE_PATH, toolSilenceRoutes } from "../src/serverEntry.ts";

const files = () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-tool-silence-"));
  return (spaceId: string) => join(dir, spaceId, "tool-silence.json");
};
const MINUTE = 60_000;

test("the limit is ten minutes until a Space picks another, survives a reload and never reaches another Space", () => {
  const fileOf = files();
  const service = createToolSilenceService(fileOf);
  assert.equal(service.get("a").minutes, 10);
  service.set("a", 30, "owner");
  assert.equal(service.get("a").minutes, 30);
  assert.equal(service.limitMs("a", Date.now() + 1), 30 * MINUTE);
  assert.equal(service.get("b").minutes, 10);
  assert.equal(service.limitMs("b", Date.now()), 10 * MINUTE);
  assert.equal(service.limitMs(undefined, Date.now()), 10 * MINUTE);
  assert.equal(createToolSilenceService(fileOf).get("a").minutes, 30);
});

test("a silence that began before a change keeps the limit it began with", () => {
  let now = 1_000_000_000;
  const service = createToolSilenceService(files(), () => now);
  service.set("a", 60, "owner");
  now += 5 * MINUTE;
  const quietSince = now;
  now += 25 * MINUTE;
  service.set("a", 30, "owner");
  now += 1_000;
  service.set("a", 10, "owner");
  assert.equal(service.limitMs("a", quietSince), 60 * MINUTE, "a lower limit never stops a running silence at once");
  assert.equal(service.limitMs("a", now), 10 * MINUTE);
  assert.equal(toolSilenceMinutesAt(service.get("a"), quietSince), 60, "a client reads the same answer");
  now += 24 * 60 * MINUTE;
  service.set("a", 20, "owner");
  assert.deepEqual(service.get("a").earlier?.map((entry) => entry.minutes), [10], "old changes are dropped");
});

test("only the offered values are accepted; an unreadable file reads as ten minutes", () => {
  const fileOf = files();
  const service = createToolSilenceService(fileOf);
  for (const value of [0, 5, 15, 61, "30", null]) {
    assert.throws(() => service.set("a", value as never, "owner"), { code: "invalid-input" });
  }
  mkdirSync(dirname(fileOf("bad")), { recursive: true });
  writeFileSync(fileOf("bad"), JSON.stringify({ minutes: 600 }));
  assert.equal(service.get("bad").minutes, 10);
  writeFileSync(fileOf("bad"), "{");
  assert.equal(service.get("bad").minutes, 10);
});

const request = (opts: { method?: string; body?: Record<string, unknown>; owner?: boolean; internal?: boolean; spaceId?: string }) => {
  let sent: unknown;
  const value = {
    method: opts.method ?? "GET",
    path: TOOL_SILENCE_PATH,
    ingress: opts.internal ? { kind: "internal", policy: "agent-tools" } : { kind: "public-http" },
    principal: { kind: "owner-session", userId: "u", sessionId: "s" },
    space: { spaceId: opts.spaceId ?? "a", userId: "u", role: opts.owner === false ? "member" : "owner", instanceOwner: opts.owner !== false },
    body: async () => opts.body ?? {},
    json: (_status: number, body: unknown) => { sent = body; },
  } as unknown as RouteRequest;
  return { value, sent: () => sent as Record<string, unknown> };
};

test("any member reads the limit; only the instance owner changes it, and only a person raises it", async () => {
  const fileOf = files();
  const service = createToolSilenceService(fileOf);
  const routes = toolSilenceRoutes(service);
  const member = request({ owner: false });
  assert.equal(await routes(member.value), true);
  assert.equal(member.sent().minutes, 10);
  assert.equal(member.sent().canEdit, false);
  assert.equal("changedBy" in member.sent(), false, "who changed it is not shown");
  await assert.rejects(routes(request({ method: "PUT", body: { minutes: 30 }, owner: false }).value), { code: "forbidden" });
  await assert.rejects(routes(request({ method: "PUT", body: { minutes: 30 }, internal: true }).value), { code: "forbidden" });
  assert.equal(service.get("a").minutes, 10);
  const owner = request({ method: "PUT", body: { minutes: 30, expectedRevision: 0 } });
  await routes(owner.value);
  assert.equal(owner.sent().minutes, 30);
  assert.equal(owner.sent().revision, 1);
  await assert.rejects(routes(request({ method: "PUT", body: { minutes: 20, expectedRevision: 0 } }).value), { code: "conflict" });
  await assert.rejects(routes(request({ method: "PUT", body: { minutes: 15 } }).value), { code: "invalid-input" });
  const other = request({ spaceId: "b" });
  await routes(other.value);
  assert.equal(other.sent().minutes, 10);
  assert.equal(JSON.parse(readFileSync(fileOf("a"), "utf8")).minutes, 30);
});
