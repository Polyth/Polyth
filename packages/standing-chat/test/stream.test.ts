import assert from "node:assert/strict";
import test from "node:test";
import type { RouteRequest, SaidMessage } from "@polyth/contracts";
import { standingRoutes, type StandingBook } from "../src/server.ts";
import { telescope } from "../src/telescope.ts";
import { standingSource } from "../widgets/source.ts";
import { createStandingStream, keepSame, type StandingStream } from "../widgets/stream.ts";
import { fakeSessions, message } from "./fakeSaid.ts";

const start = Date.parse("2026-12-21T20:00:00+02:00");

/** A browser and a server around one list of messages. */
function rig(talk: SaidMessage[], extra: { seenAt?: number; skew?: number; book?: Partial<StandingBook> } = {}) {
  const at = { now: start };
  const asked: string[] = [];
  const broken = { on: false };
  let seenAt = extra.seenAt;
  const handler = standingRoutes({
    prefix: "/api/owner/standing", now: () => at.now, sessions: () => fakeSessions(talk),
    open: async () => ({
      timeZone: "Europe/Kyiv", sessions: ["s1"], seen: { at: () => seenAt, set: (next) => { seenAt = next; } }, ...extra.book,
    }),
  });
  const source = standingSource(async (path, init = {}) => {
    const url = new URL(path, "http://test");
    asked.push(`${url.pathname.split("/").at(-1)}${url.search}`);
    if (broken.on) throw new Error("offline");
    let answer: unknown;
    await handler({
      url, path: url.pathname, method: init.method ?? "GET", body: async () => init.body ?? {},
      json: (_code: number, body: unknown) => { answer = structuredClone(body); },
    } as unknown as RouteRequest);
    return answer;
  }, "/api/owner/standing", { project: "p 1" });
  let id = 0;
  const stream = createStandingStream(source, { now: () => at.now + (extra.skew ?? 0), newId: () => `out-${++id}`, idle: async () => undefined });
  return { at, asked, broken, stream, talk, seen: () => seenAt };
}

const texts = (stream: StandingStream, day: string) => stream.getState().entries.get(day)?.map((entry) => entry.text);
const daily = (count: number) => Array.from({ length: count }, (_, index) => message(new Date(start - index * 86_400_000).toISOString(), "user", `День ${index}`));

test("one request brings a page that is complete at first sight", async () => {
  const { stream, asked } = rig([
    message("2026-12-20T09:00:00+02:00", "user", "Учора"), message("2026-12-21T09:00:00+02:00", "assistant", "Доброго ранку"),
  ]);
  assert.equal(stream.getState().phase, "loading");
  await stream.load();
  const state = stream.getState();
  assert.deepEqual([state.phase, state.today, [...state.open]], ["ready", "2026-12-21", ["day:2026-12-21"]]);
  assert.deepEqual(texts(stream, "2026-12-21"), ["Доброго ранку"]);
  assert.deepEqual(asked, ["contents?project=p+1"]);
});

test("a quiet today shows the last day that holds something", async () => {
  const { stream } = rig([message("2026-12-18T09:00:00+02:00", "assistant", "До понеділка")]);
  await stream.load();
  assert.deepEqual([...stream.getState().open], ["day:2026-12-18"]);
});

test("days with news the person has not read are open too, the ones they wrote alone are not", async () => {
  const { stream } = rig([
    message("2026-12-17T09:00:00+02:00", "assistant", "Прочитано"), message("2026-12-19T09:00:00+02:00", "assistant", "Новина"),
    message("2026-12-20T09:00:00+02:00", "assistant", "Ще новина"), message("2026-12-21T09:00:00+02:00", "assistant", "Сьогодні"),
  ], { seenAt: Date.parse("2026-12-18T00:00:00+02:00") });
  await stream.load();
  assert.deepEqual([...stream.getState().open].sort(), ["day:2026-12-19", "day:2026-12-20", "day:2026-12-21"]);
  assert.equal(stream.getState().unread?.after, Date.parse("2026-12-18T00:00:00+02:00"));
});

test("a refresh reads today only and keeps every unchanged entry as it was", async () => {
  const { stream, asked, talk } = rig([message("2026-12-21T09:00:00+02:00", "user", "Привіт")]);
  await stream.load();
  const before = stream.getState();
  await stream.refresh();
  assert.equal(stream.getState().entries, before.entries);
  talk.push(message("2026-12-21T09:01:00+02:00", "assistant", "Вітаю"));
  await stream.refresh();
  assert.deepEqual(asked.slice(1), ["day?project=p+1&day=2026-12-21", "day?project=p+1&day=2026-12-21"]);
  assert.equal(stream.getState().entries.get("2026-12-21")![0], before.entries.get("2026-12-21")![0]);
  assert.deepEqual(stream.getState().days.at(-1)!.kinds, { you: 1, them: 1 });
});

test("another day is read again only when it is on the page", async () => {
  const note = { text: "Без стрибків" };
  const { stream, asked } = rig([message("2026-12-21T09:00:00+02:00", "user", "Привіт")], {
    seenAt: Date.parse("2026-12-20T00:00:00+02:00"),
    book: { records: ({ from, to }) => [{ id: "fact", kind: "fact", at: Date.parse("2026-12-20T09:00:00+02:00"), ...note }].filter(({ at }) => at >= from && at < to) },
  });
  await stream.load();
  note.text = "Більше не враховую";
  await stream.refresh("2026-12-19");
  assert.equal(asked.length, 1, "nobody sees that day");
  await stream.refresh("2026-12-20");
  assert.deepEqual(asked.slice(1), ["day?project=p+1&day=2026-12-20"]);
  assert.deepEqual(texts(stream, "2026-12-20"), ["Більше не враховую"]);
});

test("refreshes asked for while one runs become one more", async () => {
  const { stream, asked } = rig([message("2026-12-21T09:00:00+02:00", "user", "Привіт")]);
  await stream.load();
  await Promise.all([stream.refresh(), stream.refresh(), stream.refresh()]);
  assert.equal(asked.length, 3);
});

test("midnight begins a new day and leaves the last one open", async () => {
  const { stream, at, talk } = rig([message("2026-12-21T19:00:00+02:00", "user", "Добрий вечір")]);
  await stream.load();
  at.now = Date.parse("2026-12-22T00:01:00+02:00");
  talk.push(message("2026-12-22T00:00:30+02:00", "assistant", "Доброї ночі"));
  await stream.refresh();
  assert.equal(stream.getState().today, "2026-12-22");
  assert.deepEqual([...stream.getState().open], ["day:2026-12-21", "day:2026-12-22"]);
  assert.deepEqual(texts(stream, "2026-12-22"), ["Доброї ночі"]);
});

test("words show at once, stand after the last answer and give way to their own entry", async () => {
  // This browser's clock is an hour behind the server's.
  const { stream, at, talk } = rig([message("2026-12-21T19:59:00+02:00", "assistant", "Як справи?")], { skew: -3_600_000 });
  await stream.load();
  let release!: () => void;
  const sent = stream.say({ text: "Добре" }, (id) => new Promise((done) => {
    release = () => { talk.push(message(new Date(at.now).toISOString(), "user", "Добре", { clientOperationId: id })); done(null); };
  }));
  const [words] = stream.getState().outgoing;
  assert.deepEqual([words!.text, words!.state], ["Добре", "sending"]);
  assert.ok(words!.at > stream.getState().entries.get("2026-12-21")![0]!.at);
  release();
  assert.equal(await sent, true);
  assert.deepEqual(stream.getState().outgoing, []);
  assert.equal(stream.getState().entries.get("2026-12-21")!.at(-1)!.clientId, "out-1");
});

test("words that did not go out stay, and can be sent again or taken back", async () => {
  const { stream, talk } = rig([message("2026-12-21T19:59:00+02:00", "assistant", "Як справи?")]);
  await stream.load();
  let tries = 0;
  const deliver = async (id: string) => {
    tries += 1;
    if (tries < 2) throw new Error("offline");
    talk.push(message("2026-12-21T20:00:00+02:00", "user", "Добре", { clientOperationId: id }));
  };
  assert.equal(await stream.say({ text: "Добре" }, deliver), false);
  assert.equal(stream.getState().outgoing[0]!.state, "failed");
  assert.equal(await stream.retry("out-1"), true);
  assert.deepEqual(stream.getState().outgoing, []);
  assert.equal(await stream.say({ text: "Інше" }, async () => { throw new Error("offline"); }), false);
  stream.drop("out-2");
  assert.deepEqual(stream.getState().outgoing, []);
});

test("a part opens when it can show what it holds, and says when it cannot", async () => {
  const { stream, broken } = rig([
    message("2026-10-05T09:00:00+03:00", "user", "Жовтень"), message("2026-12-15T09:00:00+02:00", "user", "Тиждень тому"), message("2026-12-21T09:00:00+02:00", "user", "Сьогодні"),
  ]);
  await stream.load();
  const spans = () => telescope(stream.getState().days, stream.getState().today);
  const day = () => spans().find((span) => span.key === "day:2026-12-15")!;
  const opening = stream.toggle(day());
  assert.deepEqual([...stream.getState().opening], ["day:2026-12-15"]);
  assert.equal(stream.getState().open.has("day:2026-12-15"), false);
  await opening;
  assert.equal(stream.getState().open.has("day:2026-12-15"), true);
  assert.deepEqual(texts(stream, "2026-12-15"), ["Тиждень тому"]);
  await stream.toggle(day());
  assert.equal(stream.getState().open.has("day:2026-12-15"), false);

  broken.on = true;
  const october = spans().find((span) => span.key === "month:2026-10")!;
  await stream.toggle(october);
  assert.deepEqual([...stream.getState().failed], ["month:2026-10"]);
  broken.on = false;
  await stream.toggle(october);
  // Its only day opens with it.
  assert.equal(stream.getState().open.has("day:2026-10-05"), true);
  assert.deepEqual([...stream.getState().failed], []);
});

test("old months come quietly until the beginning, and a far day can be reached at once", async () => {
  const { stream, asked } = rig(daily(400));
  await stream.load();
  assert.ok(stream.getState().days.length < 100);
  assert.equal(await stream.reveal("2025-12-25"), true);
  assert.deepEqual(texts(stream, "2025-12-25"), ["День 361"]);
  assert.equal(stream.getState().open.has("month:2025-12"), true);
  assert.equal(stream.getState().open.has("day:2025-12-25"), true);
  await stream.readBack();
  assert.equal(stream.getState().before, null);
  assert.equal(stream.getState().days.length, 400);
  assert.equal(new Set(asked.filter((path) => path.startsWith("contents"))).size, asked.filter((path) => path.startsWith("contents")).length);
  assert.equal(await stream.reveal("2020-01-01"), false);
});

test("reading is told once and only forward; news read before is no longer new on return", async () => {
  const { stream, asked, seen } = rig([message("2026-12-21T09:00:00+02:00", "assistant", "Новина")], { seenAt: Date.parse("2026-12-20T00:00:00+02:00") });
  await stream.load();
  const at = stream.getState().entries.get("2026-12-21")![0]!.at;
  stream.seen(at);
  stream.seen(at);
  stream.seen(at - 1);
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(seen(), at);
  assert.equal(asked.filter((path) => path.startsWith("seen")).length, 1);
  // The mark stays where it was while the person reads, and moves when they come back.
  assert.equal(stream.getState().unread?.after, Date.parse("2026-12-20T00:00:00+02:00"));
  await stream.enter();
  assert.equal(stream.getState().unread?.after, at);
});

test("each stream tells once how far it was read, even when the owner knows it: the chats behind the page may not", async () => {
  const day = "2026-12-21T09:00:00+02:00";
  const later = Date.parse("2026-12-21T10:00:00+02:00");
  const { stream, asked, seen } = rig([message(day, "assistant", "Новина")], { seenAt: later });
  await stream.load();
  stream.seen(Date.parse(day));
  stream.seen(Date.parse(day));
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(asked.filter((path) => path.startsWith("seen")).length, 1);
  assert.equal(seen(), later, "never back to an earlier moment");
});

test("what comes while the person is here is not marked as news, and answering takes the mark away", async () => {
  const { stream } = rig([message("2026-12-21T09:00:00+02:00", "assistant", "Новина")], { seenAt: Date.parse("2026-12-20T00:00:00+02:00") });
  await stream.load();
  const { unread, entries } = stream.getState();
  assert.ok(entries.get("2026-12-21")![0]!.at <= unread!.until);
  assert.ok(unread!.until <= stream.now(), "it ends with the moment they came");
  await stream.enter();
  assert.ok(Number.isFinite(stream.getState().unread!.until));
  await stream.say({ text: "Бачу" }, async () => undefined);
  assert.equal(stream.getState().unread, null);
});

test("a first read that fails says so and can be tried again", async () => {
  const { stream, broken } = rig([message("2026-12-21T09:00:00+02:00", "user", "Привіт")]);
  broken.on = true;
  await assert.rejects(stream.load(), /offline/);
  assert.equal(stream.getState().phase, "failed");
  broken.on = false;
  await stream.enter();
  assert.equal(stream.getState().phase, "ready");
});

test("an unchanged page is the same page", () => {
  const page = [{ id: "a", kind: "you", at: 1, text: "x" }, { id: "b", kind: "them", at: 2, text: "y" }];
  assert.equal(keepSame(page, structuredClone(page)), page);
  const changed = keepSame(page, [structuredClone(page[0]!), { ...page[1]!, text: "z" }]);
  assert.equal(changed[0], page[0]);
  assert.notEqual(changed[1], page[1]);
});

test("words the owner queued wait last until the page has them", async () => {
  const { stream, talk } = rig([message("2026-12-21T09:00:00+02:00", "assistant", "Пишу довгу відповідь")]);
  await stream.load();
  assert.equal(await stream.say({ text: "І ще одне" }, async () => ({ queued: true })), true);
  assert.equal(stream.getState().outgoing[0]!.state, "queued");
  talk.push({ ...message("2026-12-21T20:01:00+02:00", "user", "І ще одне"), clientOperationId: stream.getState().outgoing[0]!.id });
  await stream.refresh();
  assert.deepEqual(stream.getState().outgoing, []);
});

test("coming back from a jump closes what the jump had opened", async () => {
  const { stream } = rig(daily(120));
  await stream.load();
  const before = stream.getState().open;
  await stream.reveal("2026-10-05");
  assert.equal(stream.getState().open.has("month:2026-10"), true);
  stream.refold(before);
  assert.equal(stream.getState().open, before);
});
