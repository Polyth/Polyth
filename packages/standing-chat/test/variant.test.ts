// The smallest variant: a diary. Its own words, one record of its own kind and
// one result kind of its own, built only from what the package exports.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject, RouteRequest, SessionProjection } from "@polyth/contracts";
import {
  checkResult, openMatters, standingRoutes, type ResultKind, type StandingBook, type StandingRecord,
} from "../src/server.ts";

const NOW = Date.parse("2026-12-21T20:00:00+02:00");
const mood: ResultKind = {
  kind: "mood",
  check: (value: JsonObject) => ({ value: String(value.value ?? "") }),
  words: (value: JsonObject) => `Настрій: ${String(value.value ?? "")}`,
};

test("a diary built from the exports serves contents, a day, search and its matters", async () => {
  const diary: StandingRecord[] = [
    { id: "you-1", kind: "you", at: Date.parse("2026-12-20T09:00:00+02:00"), text: "Купила горнята для майстерні", words: "Купила горнята для майстерні" },
    { id: "mood-1", kind: "mood", at: Date.parse("2026-12-20T20:00:00+02:00"), text: "Спокійно", data: { value: "спокій" }, words: "Настрій спокій" },
  ];
  const store = openMatters(join(mkdtempSync(join(tmpdir(), "diary-")), "matters.json"));
  const chats = new Map<string, SessionProjection>();
  const book: StandingBook = {
    timeZone: "Europe/Kyiv",
    sessions: [],
    records: ({ from, to }) => diary.filter((one) => one.at >= from && one.at < to),
    recordsSince: diary[0]!.at,
    matters: {
      ...store,
      kinds: [mood],
      start: async (input) => {
        const id = `matter-${store.list().length + 1}`;
        chats.set(id, { id, projectId: "p", title: input.title ?? "Запис", status: "working", createdAt: NOW, updatedAt: NOW, lastTurnAt: NOW });
        return store.add({ sessionId: id, title: input.title ?? "Запис", asked: input.text, at: NOW });
      },
    },
  };
  const sessions = {
    async said() { return { messages: [], before: null }; },
    async searchSaid() { return { hits: [], total: 0, before: null }; },
    async saidDays() { return []; },
    async snapshot(id: string): Promise<SessionProjection> {
      const chat = chats.get(id);
      if (!chat) throw Object.assign(new Error("not found"), { code: "not-found" });
      return chat;
    },
  };
  const handler = standingRoutes({
    prefix: "/api/diary/standing",
    now: () => NOW,
    open: async () => book,
    sessions: () => sessions,
  });
  const call = async (method: "GET" | "POST", path: string, body: JsonObject = {}) => {
    let answer: { status: number; body: any } | undefined;
    const url = new URL(`http://test/api/diary/standing/${path}`);
    const handled = await handler({
      method, path: url.pathname, url, space: { spaceId: "home" }, body: async () => body,
      json: (status: number, data: unknown) => { answer = { status, body: structuredClone(data) }; },
    } as unknown as RouteRequest);
    assert.equal(handled, true);
    return answer!;
  };

  const contents = await call("GET", "contents");
  assert.equal(contents.status, 200);
  assert.deepEqual(contents.body.days.map((day: any) => [day.day, day.kinds]), [["2026-12-20", { you: 1, mood: 1 }]]);

  const day = await call("GET", "day?day=2026-12-20");
  assert.deepEqual(day.body.days[0].entries.map((entry: any) => [entry.kind, entry.text]), [["you", "Купила горнята для майстерні"], ["mood", "Спокійно"]]);

  const found = await call("GET", `search?q=${encodeURIComponent("спокій")}`);
  assert.deepEqual(found.body.hits.map((hit: any) => [hit.kind, hit.id]), [["mood", "mood-1"]]);

  const begun = await call("POST", "matters", { text: "Замовити ще горнят" });
  assert.equal(begun.status, 201);
  const listed = await call("GET", "matters");
  assert.deepEqual(listed.body.matters.map((one: any) => one.id), [begun.body.id]);

  const result = store.results.add(begun.body.id, { at: NOW, kind: "mood", value: { value: "спокій" }, sentence: "Спокійно", by: "it" });
  assert.deepEqual(checkResult("mood", result.value, book.matters!.kinds), { kind: "mood", value: { value: "спокій" } });
  const changed = await call("POST", `matters/${begun.body.id}/results`, { from: result.id, kind: "mood", value: { value: "тихо" } });
  assert.equal(changed.status, 201);
  assert.deepEqual([changed.body.kind, changed.body.value], ["mood", { value: "тихо" }]);
});
