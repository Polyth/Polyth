import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSessionFind, sessionFindSummaryQuery, sessionFindText, type SessionIsolation, type SessionProjection } from "@polyth/contracts";
import { createStore } from "../src/index.ts";

const isolation = (state: string) => ({
  kind: "git-worktree", createdAt: "today", worktreePath: "/w", worktreeBranch: "polyth/isolate/x", targetPath: "/t", targetBranch: "main", baseCommit: "b", state,
}) as unknown as SessionIsolation;

test("finder reads filter by state, isolation, labels, errors and message text in the store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "polyth-session-find-"));
  try {
    const store = createStore(join(dir, "sessions.db"));
    let updatedAt = 10;
    const put = (id: string, extra: Partial<SessionProjection> = {}, spaceId = "space") =>
      store.upsertProjection({ id, spaceId, projectId: "p", title: id, status: "idle", createdAt: 1, updatedAt: updatedAt++, ...extra });
    const bug = await store.labelCreate("Баг", "#ff0000", "space");
    const foreignBug = await store.labelCreate("баг", "#ff0000", "other");
    await put("done-ok");
    await store.append("done-ok", "turn/stopped", { turnId: "t1", reason: "error", error: "old failure" });
    await store.append("done-ok", "turn/stopped", { turnId: "t2", reason: "completed" });
    await put("turn-error", { labelIds: [bug.id] });
    await store.append("turn-error", "turn/stopped", { turnId: "t1", reason: "error", error: "provider said\n  429   rate limited" });
    await put("start-failed");
    await store.append("start-failed", "session/start-failed", { code: "spawn", message: "harness missing" });
    await put("failed", { status: "failed" });
    await put("working-after-error", { status: "working" });
    await store.append("working-after-error", "turn/stopped", { turnId: "t1", reason: "error", error: "x" });
    await put("iso-ready", { isolation: isolation("merge-ready"), pinned: { position: 0 } });
    await put("iso-missing-child", { isolation: isolation("missing"), parentId: "iso-ready" });
    await put("paused", { paused: { at: 1, stopSeq: 1 }, model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } });
    await put("archived", { status: "archived" });
    await put("foreign-label", { labelIds: [foreignBug.id] }, "other");
    await store.append("paused", "user/message", { text: "please look at the rate limiter" });

    const find = async (line: string, extra: Record<string, unknown> = {}) => {
      const parsed = parseSessionFind(line, { self: "iso-ready", now: 1_000_000 });
      assert.ok(parsed.ok, line);
      return store.summaries!({ spaceId: "space", projectId: "p", ...sessionFindSummaryQuery(parsed.query), ...extra });
    };
    const ids = async (line: string) => (await find(line)).sessions.map((session) => session.id).sort();

    assert.deepEqual(await ids("is:failed"), ["failed", "start-failed", "turn-error"]);
    // A later clean stop clears an earlier error; a running chat is not "failed".
    assert.deepEqual(await ids("is:done"), ["done-ok", "iso-missing-child", "iso-ready", "paused"]);
    assert.deepEqual(await ids("is:isolated"), ["iso-missing-child", "iso-ready"]);
    assert.deepEqual(await ids("iso:missing"), ["iso-missing-child"]);
    assert.deepEqual(await ids("is:isolated is:top"), ["iso-ready"]);
    assert.deepEqual(await ids("parent:me"), ["iso-missing-child"]);
    assert.deepEqual(await ids("is:pinned"), ["iso-ready"]);
    assert.ok(!(await ids("-is:pinned")).includes("iso-ready"));
    assert.deepEqual(await ids("is:paused"), ["paused"]);
    assert.deepEqual(await ids("model:SONNET"), ["paused"]);
    assert.deepEqual(await ids("label:баг"), ["turn-error"]);
    assert.deepEqual(await ids("label:nothing"), []);
    assert.deepEqual(await ids("text:\"rate limiter\""), ["paused"]);
    assert.deepEqual(await ids("id:iso-r"), ["iso-ready"]);
    assert.deepEqual(await ids("is:archived"), ["archived"]);
    assert.ok(!(await ids("")).includes("archived"));
    assert.ok((await ids("in:all")).includes("archived"));
    assert.deepEqual(await ids("is:working"), ["working-after-error"]);
    assert.ok(!(await ids("-is:working")).includes("working-after-error"));

    const page = await find("is:failed");
    assert.deepEqual(page.found?.["turn-error"], { labels: ["Баг"], error: "provider said 429 rate limited" });
    assert.deepEqual(page.found?.["start-failed"], { error: "harness missing" });
    assert.equal((await find("is:isolated")).found?.["iso-ready"]?.isolation, "merge-ready");
    // Plain reads carry no finder facts.
    assert.equal((await store.summaries!({ spaceId: "space", projectId: "p" })).found, undefined);

    // Paging: the head line names the cursor that continues the listing.
    const first = await find("", { limit: 2 });
    const text = sessionFindText(first, "in P", { now: first.sessions[0]!.updatedAt });
    const cursor = /before:(\S+)/.exec(text)?.[1];
    assert.ok(cursor, text);
    const rest = await find(`before:${cursor}`, { limit: 100 });
    assert.equal(rest.sessions.some((session) => first.sessions.some((seen) => seen.id === session.id)), false);
    assert.equal(first.sessions.length + rest.sessions.length, (await find("", { limit: 100 })).sessions.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
