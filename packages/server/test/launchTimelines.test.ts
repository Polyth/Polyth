import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpaceContext } from "@polyth/contracts";
import {
  launchTimelineRoutes,
  LAUNCH_TIMELINES_PATH,
  LAUNCH_TIMELINE_MAX_BODY_BYTES,
  retainLaunchTimelines,
  type StoredLaunchTimeline,
} from "../src/routes/launchTimelines.ts";
import { CORE_REMOTE_ACCESS, findRemoteHttpRule } from "../src/remotePolicy.ts";

const NOW = 1_797_000_000_000;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "polyth-launch-timelines-"));
  const space = (spaceId: string, userId: string): SpaceContext => {
    // A resolved Space's storage root always exists.
    mkdirSync(join(root, spaceId), { recursive: true });
    return {
      spaceId,
      spaceSlug: spaceId,
      userId,
      role: "owner",
      deployment: "local-trusted",
      storageDir: join(root, spaceId),
    };
  };
  const handler = launchTimelineRoutes({ now: () => NOW });
  const call = async (ctx: SpaceContext, method: string, body?: unknown, query = "") => {
    let result: { code: number; body: unknown } | undefined;
    const handled = await handler({
      path: LAUNCH_TIMELINES_PATH,
      method,
      url: new URL(`${LAUNCH_TIMELINES_PATH}${query}`, "http://polyth.local"),
      space: ctx,
      principal: { kind: "paired-device" },
      body: async () => body,
      json: (code: number, value: unknown) => { result = { code, body: value }; },
    } as never);
    return { handled, result };
  };
  const records = async (ctx: SpaceContext, query = "") =>
    ((await call(ctx, "GET", undefined, query)).result?.body as { records: Record<string, unknown>[] }).records;
  return { root, space, call, records, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("a launch timeline is stored for the person who sent it and read back newest first", async () => {
  const { space, call, records, cleanup } = fixture();
  try {
    const me = space("sp1", "u1");
    for (const at of [NOW - 3_000, NOW - 2_000, NOW - 1_000]) {
      const stored = await call(me, "POST", { v: 1, at, marks: { script: 120.4, revealed: 1890 }, link: { helloAt: -300, portReused: true }, info: { kind: "native" } });
      assert.deepEqual(stored.result, { code: 200, body: { stored: true } });
    }
    const mine = await records(me);
    assert.deepEqual(mine.map((record) => record.at), [NOW - 1_000, NOW - 2_000, NOW - 3_000]);
    assert.deepEqual(mine[0], {
      v: 1,
      at: NOW - 1_000,
      receivedAt: NOW,
      client: "paired-device",
      marks: { script: 120, revealed: 1890 },
      link: { helloAt: -300, portReused: true },
      info: { kind: "native" },
    });
    assert.equal((await records(me, "?limit=1")).length, 1);
    await assert.rejects(() => call(me, "GET", undefined, "?limit=0"), /limit must be/);
  } finally {
    cleanup();
  }
});

test("another person and another Space never see a launch timeline", async () => {
  const { root, space, call, records, cleanup } = fixture();
  try {
    await call(space("sp1", "u1"), "POST", { v: 1, at: NOW, marks: { script: 1 } });
    assert.deepEqual(await records(space("sp1", "u2")), []);
    assert.deepEqual(await records(space("sp2", "u1")), []);
    assert.equal((await records(space("sp1", "u1"))).length, 1);
    // The file lives inside the sender's Space and its name is not the user id.
    const files = readdirSync(join(root, "sp1", "diagnostics", "launch-timelines"));
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^[0-9a-f]{32}\.json$/);
  } finally {
    cleanup();
  }
});

test("a launch timeline keeps named scalars only and stays bounded", async () => {
  const { space, call, records, cleanup } = fixture();
  try {
    const me = space("sp1", "u1");
    await assert.rejects(() => call(me, "POST", { v: 2, at: NOW }), /unsupported launch timeline/);
    await assert.rejects(() => call(me, "POST", { v: 1, at: "now" }), /unix time/);
    await assert.rejects(() => call(me, "POST", { v: 1, at: NOW, marks: [1, 2] }), /marks must be an object/);
    const marks = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`m${index}`, index]));
    await call(me, "POST", {
      v: 1,
      at: NOW,
      marks: { ...marks, "bad key": 1, text: "no", huge: 1e18, nan: Number.NaN },
      link: { path: "direct", nested: { a: 1 }, long: "x".repeat(65) },
      info: JSON.parse('{"__proto__": {"polluted": true}, "kind": "native"}'),
      extra: "dropped",
    });
    const [record] = await records(me);
    assert.equal(Object.keys(record!.marks as object).length, 64);
    assert.deepEqual(record!.link, { path: "direct" });
    assert.deepEqual(record!.info, { kind: "native" });
    assert.equal("extra" in record!, false);
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
    for (let index = 0; index < 70; index += 1) await call(me, "POST", { v: 1, at: NOW + index });
    assert.equal((await records(me, "?limit=60")).length, 60);
  } finally {
    cleanup();
  }
});

test("a paired device may report and read its launch timelines within the body bound", () => {
  const policies = [{ owner: "core", policy: CORE_REMOTE_ACCESS }];
  const post = findRemoteHttpRule(policies, "POST", LAUNCH_TIMELINES_PATH);
  assert.equal(post?.rule.mutation, true);
  assert.equal(post?.rule.maxBodyBytes, LAUNCH_TIMELINE_MAX_BODY_BYTES);
  assert.equal(findRemoteHttpRule(policies, "GET", LAUNCH_TIMELINES_PATH)?.rule.mutation, false);
  assert.equal(findRemoteHttpRule(policies, "DELETE", LAUNCH_TIMELINES_PATH), null);
});

test("returns to a live page never push launches out of the kept window", () => {
  const record = (at: number, navigation: string): StoredLaunchTimeline => ({
    v: 1, at, receivedAt: at, client: "paired-device", marks: {}, link: {}, info: { navigation },
  });
  // Three launches, then far more returns than one window holds.
  const records = [
    record(1, "navigate"), record(2, "navigate"), record(3, "reload"),
    ...Array.from({ length: 200 }, (_, index) => record(10 + index, "resume")),
  ];
  const kept = retainLaunchTimelines(records);
  assert.deepEqual(kept.filter((entry) => entry.info.navigation !== "resume").map((entry) => entry.at), [1, 2, 3]);
  const resumes = kept.filter((entry) => entry.info.navigation === "resume").map((entry) => entry.at);
  assert.equal(resumes.length, 60);
  assert.equal(resumes[0], 150);
  assert.equal(resumes.at(-1), 209);
  // Arrival order survives, and launches are bounded the same way.
  assert.deepEqual(kept.map((entry) => entry.at), [...kept.map((entry) => entry.at)].sort((a, b) => a - b));
  const launches = retainLaunchTimelines(Array.from({ length: 70 }, (_, index) => record(index, "navigate")));
  assert.equal(launches.length, 60);
  assert.equal(launches[0]!.at, 10);
});
