// A lookup by event type must not walk a chat's whole log: a long one is
// hundreds of megabytes on disk, and the server answers nobody meanwhile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersistedRuntimeBinding, SessionEvent, SessionProjection } from "@polyth/contracts";
import { createStore, type Store } from "../src/index.ts";

const proj = (id: string, over: Partial<SessionProjection> = {}): SessionProjection => ({
  id, projectId: "p", spaceId: "sp", title: id, status: "idle", createdAt: 1, updatedAt: 1, ...over,
});

async function withFile(run: (path: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "polyth-typed-reads-"));
  try { await run(join(dir, "s.db")); } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function withStore<T>(path: string, run: (store: Store) => Promise<T>): Promise<T> {
  const store = createStore(path);
  try { return await run(store); } finally { await store.close(); }
}

/** How SQLite reads the log for each lookup by type that `step` makes. The
 *  store is opened anew, so it has no statement compiled before. */
async function plansOf(path: string, step: (store: Store) => Promise<unknown>): Promise<string[]> {
  const used = new Set<string>();
  await withStore(path, async (store) => {
    const { prepare } = DatabaseSync.prototype;
    DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
      used.add(sql);
      return prepare.call(this, sql);
    };
    try { await step(store); } finally { DatabaseSync.prototype.prepare = prepare; }
  });
  const db = new DatabaseSync(path);
  try {
    return [...used].filter((sql) => /\bevents\b/.test(sql) && /\btype (=|IN)/.test(sql))
      .flatMap((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((row) => row.detail))
      .filter((line) => /^(SCAN|SEARCH) (e|events)\b/.test(line));
  } finally { db.close(); }
}

/** The log in order: from its start or end, or from a `seq`, to wherever the answer is. */
const walks = (lines: readonly string[]): string[] =>
  lines.filter((line) => /^SCAN|sqlite_autoindex_events_1 \(session_id=\?( AND seq[<>]\?)*\)$/.test(line));

const RARE = "runtime/epoch-replaced";
const END = Number.MAX_SAFE_INTEGER;

/** 2,400 events: a tool result in every third, and the few `rare` ones by `seq`. */
async function longChat(store: Store, id: string, rare: Readonly<Record<number, string>>): Promise<void> {
  await store.upsertProjection(proj(id));
  for (let from = 1; from <= 2400; from += 400) {
    await store.appendBatch!(id, Array.from({ length: 400 }, (_, i) => {
      const seq = from + i;
      return { type: rare[seq] ?? (seq % 3 === 0 ? "tool/result" : "assistant/chunk"), data: { text: `${id}${seq}` } };
    }));
  }
}

test("events of any types come back the same, found by type or in log order", async () => {
  await withFile(async (path) => {
    await withStore(path, async (store) => {
      await longChat(store, "a", { 1: RARE, 2: "question/asked", 701: RARE, 1400: "question/asked", 2399: RARE });
      await longChat(store, "b", { 700: RARE, 702: RARE });
      const all = await store.events("a") as SessionEvent[];
      assert.equal(all.length, 2400);
      for (const types of [[RARE], ["question/asked", RARE], [RARE, RARE], ["tool/result"], ["tool/result", "question/asked"], ["nothing/such"]]) {
        for (const [after, through] of [[0, 2400], [0, END], [1, 2400], [700, 701], [701, 2400], [500, 1400], [0, 500], [0, 501], [2399, END], [2400, END]] as const) {
          for (const limit of [1, 2, 500]) {
            assert.deepEqual(
              await store.eventsOfTypes!("a", types, after, through, limit),
              all.filter((event) => types.includes(event.type) && event.seq > after && event.seq <= through).slice(0, limit),
              `${types.join("+")} in (${after}, ${through}], at most ${limit}`,
            );
          }
        }
      }
    });
    const read = (types: string[], through: number) => plansOf(path, (store) => store.eventsOfTypes!("a", types, 0, through));
    assert.deepEqual(walks(await read([RARE], END)), []);
    assert.equal(walks(await read(["tool/result"], END)).length, 1, "a page of common types is soon full");
    assert.equal(walks(await read([RARE], 500)).length, 1, "a range of one page needs no better way");
  });
});

test("no lookup by event type walks a chat's whole log", async () => {
  const old: PersistedRuntimeBinding = {
    backendSessionId: "old", authorityId: "owned:old", generation: 1, epoch: 0,
    continuity: "verified", protocol: "legacy", location: { directory: "/project" },
  };
  const turn = { sessionId: "b", mutationKind: "turn-submit" as const, clientOperationId: "op-1", intentEvent: { type: "user/message", data: { text: "once" } } };
  await withFile(async (path) => {
    const resetOperationId = await withStore(path, async (store) => {
      await store.upsertProjection(proj("a", { status: "epoch-pending", backendSessionId: "old", runtimeBinding: old }));
      await store.upsertProjection(proj("b"));
      for (const id of ["a", "b"]) for (let i = 0; i < 3; i++) await store.append(id, "user/message", { text: `${id}${i}` });
      await store.prepareOperation(turn);
      const { operation } = await store.prepareOperation({
        sessionId: "a", mutationKind: "session-reset",
        intentEvent: { type: "session/reset-intended", data: { reason: "runtime-epoch" }, ignorable: true },
      });
      await store.claimOperation(operation.operationId);
      await store.settleOperation(operation.operationId, { kind: "confirmed", receipt: "new" });
      return operation.operationId;
    });
    const lookups: Record<string, (store: Store) => Promise<unknown>> = {
      "prompt navigation": (store) => store.listSessionPrompts({ spaceId: "sp", sessionId: "a", limit: 1 }),
      "a chat's prompt history": (store) => store.listPromptHistory({ spaceId: "sp", sessionId: "a", limit: 40 }),
      "a Space's prompt history": (store) => store.listPromptHistory({ spaceId: "sp", limit: 40 }),
      "a repeated person message": (store) => store.personMessageByOperation!("a", "message-1"),
      "a repeated operation": (store) => store.prepareOperation(turn),
      "an epoch replacement": (store) => store.transitionRuntimeEpoch({
        sessionId: "a", expectedBinding: old, resetOperationId, reason: "authority changed",
        replacementBinding: { ...old, backendSessionId: "new", authorityId: "owned:new", epoch: 1, historyBaseline: "empty" },
        fence: { mode: "destroyed", authorityId: old.authorityId, generation: old.generation },
      }),
    };
    for (const [name, lookup] of Object.entries(lookups)) {
      const lines = await plansOf(path, lookup);
      assert.ok(lines.length > 0, `${name}: no lookup by type was seen`);
      assert.deepEqual(walks(lines), [], name);
    }
  });
});
