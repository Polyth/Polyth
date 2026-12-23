import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject, RouteRequest, SaidMessage, SessionProjection, ToolExecutionContext } from "@polyth/contracts";
import {
  checkResult, matterTools, openMatters, RESULT_BYTES, RESULTS_MAX, resultWords, standingRoutes, tableCell, tableTotal, type MatterStore, type TableValue,
} from "../src/server.ts";
import { outgoingContent } from "../src/outgoing.ts";
import { isPicture } from "../src/pictureFiles.ts";
import { phoneNumber } from "../src/resultKinds.ts";
import { fakeSessions, message } from "./fakeSaid.ts";

const NOW = Date.parse("2026-12-22T12:00:00+02:00");
const DAY = 86_400_000;
type Chats = Map<string, Partial<SessionProjection>>;

const rigOf = (chats: Chats, messages: SaidMessage[] = []) => {
  const file = join(mkdtempSync(join(tmpdir(), "results-")), "one", "matters.json");
  const store: MatterStore = openMatters(file);
  const sent: [string, string][] = [];
  const how: Array<string | undefined> = [];
  const asked: string[] = [];
  const sessions = {
    ...fakeSessions(messages),
    snapshot: async (id: string): Promise<SessionProjection> => {
      asked.push(id);
      const chat = chats.get(id);
      if (!chat) throw Object.assign(new Error("not found"), { code: "not-found" });
      return { id, projectId: "p", title: id, status: "idle", createdAt: 1, updatedAt: NOW - 1_000, ...chat };
    },
    send: async (id: string, input: { text: string; delivery?: string }) => { sent.push([id, input.text]); how.push(input.delivery); },
  };
  const routes = standingRoutes({
    prefix: "/api/x/standing", now: () => NOW,
    open: async (request) => (request.space.spaceId !== "home" ? null : { timeZone: "Europe/Kyiv", sessions: ["talk"], matters: { ...store, start: async () => { throw new Error("not here"); } } }),
    sessions: () => sessions as never,
  });
  const call = async (method: "GET" | "POST", path: string, body: JsonObject = {}, spaceId = "home") => {
    const answer = { status: 0, body: undefined as any };
    const url = new URL(`http://x/api/x/standing/${path}`);
    assert.equal(await routes({
      method, path: url.pathname, url, space: { spaceId }, body: async () => body,
      json: (status: number, value: unknown) => { answer.status = status; answer.body = JSON.parse(JSON.stringify(value)); },
    } as unknown as RouteRequest), true);
    return answer;
  };
  const tool = matterTools({
    owner: "x", target: { scope: "deployment" }, now: () => NOW,
    assertTarget: (ctx) => { if (ctx.spaceId !== "home") throw Object.assign(new Error("elsewhere"), { code: "forbidden" }); },
    conversation: async () => null,
    matter: async (ctx) => (store.bySession(ctx.sessionId) ? { matters: store, sessions } : null),
  }).find(({ descriptor }) => descriptor.id === "x.matter-result")!;
  const bring = (sessionId: string, kind: string, value: JsonObject, sentence = "Готово", spaceId = "home", cwd = "/") =>
    tool.execute!({ kind, value, sentence }, { sessionId, projectId: "p", cwd, spaceId } as ToolExecutionContext);
  return { file, store, sent, how, asked, bring, get: (path: string, spaceId?: string) => call("GET", path, {}, spaceId), post: (path: string, body?: JsonObject, spaceId?: string) => call("POST", path, body, spaceId) };
};

const letter = (text: string): JsonObject => ({ to: { name: "Майстерня", address: "clay@example.com" }, subject: "Горнята", text });
const choices: JsonObject = { items: [{ id: "a", title: "Прага", condition: "Лише до п’ятниці" }, { id: "b", title: "Відень" }] };

test("a matter brings a result, then a newer one, and the page reads both with the words that asked", async () => {
  const rig = rigOf(new Map([["s1", {}]]), [message("2026-12-22T08:00:00+02:00", "user", "Коротше, будь ласка", { sessionId: "s1" })]);
  const { id } = rig.store.add({ sessionId: "s1", title: "Лист", asked: "Напиши майстерні", at: 1 });
  assert.deepEqual((await rig.get(`matters/${id}`)).body.results, []);
  await rig.bring("s1", "letter", letter("Довгий"), "Лист готовий");
  await rig.bring("s1", "letter", letter("Короткий"));
  const { matter, results } = (await rig.get(`matters/${id}`)).body;
  assert.equal(matter.id, id);
  assert.deepEqual(results.map((one: any) => [one.value.text, one.by, one.asked, one.sentence]), [
    ["Довгий", "it", "Напиши майстерні", "Лист готовий"], ["Короткий", "it", "Коротше, будь ласка", "Готово"]]);
  assert.equal(results[1].from, results[0].id);
});

test("a correction by hand is a version, only on the newest, and the chat cannot run over it unaware", async () => {
  const rig = rigOf(new Map([["s1", {}]]));
  const { id } = rig.store.add({ sessionId: "s1", title: "Лист", at: 1 });
  await rig.bring("s1", "letter", letter("Перший"));
  const [first] = (await rig.get(`matters/${id}`)).body.results;
  const mine = await rig.post(`matters/${id}/results`, { from: first.id, value: letter("Мій") });
  assert.deepEqual([mine.status, mine.body.by, mine.body.kind, mine.body.value.text], [201, "person", "letter", "Мій"]);
  const late = await rig.post(`matters/${id}/results`, { from: first.id, value: letter("Запізнілий") });
  assert.deepEqual([late.status, late.body.newest.id], [409, mine.body.id]);
  await assert.rejects(rig.post(`matters/${id}/results`, { from: mine.body.id, value: { text: "" } }), { code: "invalid-input" });
  await assert.rejects(rig.bring("s1", "letter", letter("Наосліп")), (error: any) => error.code === "conflict" && error.message.includes("Мій"));
  await rig.bring("s1", "letter", letter("З правкою"));
  const { results } = (await rig.get(`matters/${id}`)).body;
  assert.deepEqual(results.map((one: any) => one.value.text), ["Перший", "Мій", "З правкою"]);
  assert.equal(results.some((one: any) => "seen" in one), false);
  // An older one of another kind is taken back as what it was.
  await rig.bring("s1", "document", { text: "Нотатка" });
  const newest = (await rig.get(`matters/${id}`)).body.results.at(-1);
  assert.equal((await rig.post(`matters/${id}/results`, { from: newest.id, kind: "letter", value: letter("Знову") })).body.kind, "letter");
});

test("a choice is kept and said to the chat in its own words; an open question takes it from the page instead", async () => {
  const chats: Chats = new Map([["s1", {}]]);
  const rig = rigOf(chats);
  const { id } = rig.store.add({ sessionId: "s1", title: "Куди", at: 1 });
  await rig.bring("s1", "options", choices);
  const [{ id: result }] = (await rig.get(`matters/${id}`)).body.results;
  await assert.rejects(rig.post(`matters/${id}/choose`, { result, option: "c" }), { code: "invalid-input" });
  assert.equal((await rig.post(`matters/${id}/choose`, { result: "result_old", option: "a" })).status, 409);
  const chosen = await rig.post(`matters/${id}/choose`, { result, option: "a" });
  assert.deepEqual([chosen.body.said, chosen.body.result.value.chosen, rig.sent], [true, "a", [["s1", "Прага"]]]);
  const title = "Відень";
  await assert.rejects(rig.post(`matters/${id}/choose`, { result, option: "b", words: "Щось інше" }), { code: "invalid-input" });
  chats.set("s1", { status: "working" });
  await rig.post(`matters/${id}/choose`, { result, option: "b", words: `Краще «${title}»` });
  assert.deepEqual(rig.sent.splice(1), [["s1", `Краще «${title}»`]], "another choice is said as one");
  assert.equal(rig.how.at(-1), "interrupt", "and it does not go on with the first");
  chats.set("s1", { status: "waiting", attention: { questions: 1, permissions: 0, unread: 0 } });
  assert.equal((await rig.post(`matters/${id}/choose`, { result, option: "b" })).body.said, false);
  assert.equal(rig.sent.length, 1);
  assert.equal((await rig.get(`matters/${id}`)).body.results.length, 1, "a choice is no version");
});

test("a choice that could not be said is not kept", async () => {
  const rig = rigOf(new Map([["s1", {}]]));
  const { id } = rig.store.add({ sessionId: "s1", title: "Куди", at: 1 });
  await rig.bring("s1", "options", choices);
  const [{ id: result }] = (await rig.get(`matters/${id}`)).body.results;
  rig.sent.push = () => { throw new Error("offline"); };
  await assert.rejects(rig.post(`matters/${id}/choose`, { result, option: "a" }), /offline/);
  assert.equal("chosen" in (await rig.get(`matters/${id}`)).body.results[0].value, false);
});

test("nobody reaches a result past its matter: a foreign one, another Space, a chat the reader may not open", async () => {
  const chats: Chats = new Map([["s1", {}], ["s2", {}]]);
  const rig = rigOf(chats);
  const { id } = rig.store.add({ sessionId: "s1", title: "Лист", at: 1 });
  await rig.bring("s1", "letter", letter("Таємне"));
  const from = (await rig.get(`matters/${id}`)).body.results[0].id;
  const other = rigOf(chats);
  const each = async (one: typeof rig, spaceId?: string) => [
    (await one.get(`matters/${id}`, spaceId)).status, (await one.post(`matters/${id}/results`, { from, value: letter("x") }, spaceId)).status,
    (await one.post(`matters/${id}/choose`, { result: from, option: "a" }, spaceId)).status];
  assert.deepEqual(await each(other), [404, 404, 404]);
  assert.deepEqual(await each(rig, "away"), [404, 404, 404]);
  chats.delete("s1");
  assert.deepEqual(await each(rig), [404, 404, 404]);
  assert.deepEqual((await rig.get(`matters?id=${id}`)).body, { matters: [] });
  assert.equal(rig.store.results.list(id).length, 1);
  assert.equal((await rig.get("matters/..%2F..%2Fsecret")).status, 404);
  // The tool knows only the chat it is called from.
  await assert.rejects(rig.bring("s2", "letter", letter("x")), { code: "forbidden" });
  await assert.rejects(rig.bring("s1", "letter", letter("x"), "Готово", "away"), { code: "forbidden" });
  for (const bad of ["../matters", "a/b", "", "."]) assert.throws(() => rig.store.results.list(bad), { code: "not-found" });
});

test("thirty versions are kept, a too large one is refused, a damaged file is not written over", async () => {
  const rig = rigOf(new Map([["s1", {}]]));
  const { id } = rig.store.add({ sessionId: "s1", title: "Лист", at: 1 });
  for (let index = 0; index < RESULTS_MAX + 3; index += 1) await rig.bring("s1", "document", { text: `Версія ${index}` });
  const kept = rig.store.results.list(id);
  assert.deepEqual([kept.length, kept[0]!.value.text, kept.at(-1)!.value.text], [30, "Версія 3", "Версія 32"]);
  await assert.rejects(rig.bring("s1", "document", { text: "ї".repeat(RESULT_BYTES / 2) }), /larger than 128 KB/);
  writeFileSync(join(rig.file.replace(/\.json$/, ".results"), `${id}.json`), "{");
  const error = console.error;
  console.error = () => undefined;
  try {
    await assert.rejects(rig.bring("s1", "document", { text: "x" }), { code: "unavailable" });
    assert.equal((await rig.get("matters")).body.matters.length, 1);
    assert.equal((await rig.get(`search?q=${encodeURIComponent("Лист")}`)).body.hits.length, 1);
  } finally { console.error = error; }
  rig.store.drop("s1");
});

test("the search finds a matter by what its result says", async () => {
  const rig = rigOf(new Map([["s1", {}]]));
  rig.store.add({ sessionId: "s1", title: "Лист", at: NOW - 1_000 });
  await rig.bring("s1", "letter", letter("Замовляємо сорок горнят"));
  assert.equal((await rig.get(`search?q=${encodeURIComponent("сорок")}`)).body.hits.length, 1);
});

// ---- the kinds ----

const refuses = (kind: string, value: unknown, words: RegExp) => assert.throws(() => checkResult(kind, value), (error: any) => error.code === "invalid-input" && words.test(error.message), JSON.stringify(value));

test("every kind says what is missing and keeps only what it knows", () => {
  refuses("document", { title: "Без тексту" }, /text is missing/);
  refuses("document", { text: "x", sources: [{ name: "сайт", url: "javascript:alert(1)" }] }, /http/);
  assert.deepEqual(checkResult("document", { text: " Так ", html: "<b>" }).value, { text: "Так" });
  refuses("letter", { to: { address: "не адреса" }, text: "x" }, /not a mail address/);
  assert.deepEqual(checkResult("letter", { text: "x" }).value, { to: {}, text: "x" });
  refuses("options", { items: [{ title: "Один" }] }, /at least two/);
  refuses("options", { items: [{ id: "a", title: "1" }, { id: "a", title: "2" }] }, /two items have the id/);
  refuses("options", { ...choices, chosen: "z" }, /not among/);
  refuses("picture", { images: [{ url: "file:///etc/passwd", alt: "x" }] }, /http/);
  refuses("picture", { images: [{ url: "https://example.com/a.png" }] }, /alt is missing/);
  for (const path of ["../a.png", "a/../../b.png", "/etc/a.png", "file:///a.png", "C:\\a.png", "a\\..\\b.png", "https://example.com/a.png", "//example.com/a.png", ".env", "notes.md", 7]) {
    refuses("picture", { images: [{ path, alt: "x" }] } as JsonObject, /inside the project/);
  }
  refuses("picture", { images: [{ path: "a.png", url: "https://example.com/a.png", alt: "x" }] }, /not both/);
  assert.deepEqual(checkResult("picture", { images: [{ path: "./shots//знак 1.png", alt: "x", seal: "<b>" }] }).value.images, [{ path: "shots/знак 1.png", alt: "x" }]);
  refuses("nothing", { looked: [] }, /looked is missing/);
  refuses("letter", "текст", /must be an object/);
  assert.match(resultWords("nothing", { looked: [{ name: "Архів", note: "нема" }], widen: "Інші міста" }), /Архів нема Інші міста/);
});

const table: JsonObject = {
  columns: [{ id: "what", label: "Що" }, { id: "n", label: "Скільки", type: "number", edit: true }, { id: "price", label: "Ціна", type: "number", unit: "₴" }, { id: "sum", label: "Разом", type: "number", unit: "₴", of: ["n", "price"] }],
  rows: [{ id: "a", cells: { what: "Глина", n: 3, price: 0.1, sum: 999 } }, { id: "b", cells: { what: "Фарба", n: 2, price: 40 }, off: true }],
  total: { label: "Усього", column: "sum" },
};

test("a table counts by itself and refuses what cannot be counted", () => {
  const { value } = checkResult("table", table);
  const kept = value as unknown as TableValue;
  assert.equal("sum" in kept.rows[0]!.cells, false, "a counted cell is never taken on trust");
  assert.equal(tableCell(kept.rows[0]!, kept.columns[3]!, kept.columns), 0.3);
  assert.equal(tableTotal(kept), 0.3);
  refuses("table", { ...table, rows: [{ cells: { n: "3 шт" } }] }, /number, without its unit/);
  refuses("table", { ...table, total: { label: "Усього", column: "what" } }, /column of numbers/);
  refuses("table", { ...table, columns: [{ id: "x", label: "X", type: "number", of: ["x", "y"] }] }, /of must name/);
  refuses("table", { ...table, columns: [{ id: "x", label: "X", edit: true }] }, /can be edited/);
});

test("an unknown kind is kept as a document, an owner's own by its own rule", () => {
  assert.deepEqual(checkResult("recipe", { steps: ["Замісити", { also: "Випалити" }] }), { kind: "document", value: { text: "Замісити\n\nВипалити" } });
  refuses("recipe", { ok: true }, /text is missing/);
  const own = [{ kind: "recipe", check: (value: JsonObject) => ({ steps: value.steps! }), words: () => "рецепт" }];
  assert.deepEqual(checkResult("recipe", { steps: ["a"], more: 1 }, own), { kind: "recipe", value: { steps: ["a"] } });
  assert.equal(resultWords("recipe", {}, own), "рецепт");
});

// ---- many old ones ----

test("with a thousand put away a day asks only for its own, and an old one is still there by its id and by a search", async (t) => {
  const chats: Chats = new Map([["talk", {}]]);
  const rig = rigOf(chats);
  for (let index = 0; index < 1_000; index += 1) {
    const at = NOW - (1_010 - index) * DAY;
    chats.set(`s${index}`, { status: "idle", lastTurnAt: at, updatedAt: at + 1_000 });
    const { id } = rig.store.add({ sessionId: `s${index}`, title: `Стара ${index}`, at });
    rig.store.close(id, at + 2_000);
  }
  await rig.get("matters"); // whatever has to be learned once
  for (let index = 0; index < 30; index += 1) await rig.get("matters");
  rig.asked.length = 0;
  const today = new Date(NOW).toISOString().slice(0, 10);
  const times: number[] = [];
  for (let index = 0; index < 7; index += 1) {
    const from = performance.now();
    assert.equal((await rig.get(`day?day=${today}`)).status, 200);
    times.push(performance.now() - from);
  }
  const median = times.sort((a, b) => a - b)[3]!;
  t.diagnostic(`a day: median ${median.toFixed(1)} ms, slowest ${times.at(-1)!.toFixed(1)} ms, ${rig.asked.length / 7} chats asked for`);
  assert.ok(median < 50, `${median} ms`);
  assert.ok(rig.asked.length / 7 < 100, `${rig.asked.length / 7} asked`);
  const old = rig.store.list()[5]!;
  const oldDay = new Date(old.at).toISOString().slice(0, 10);
  assert.equal((await rig.get(`day?day=${oldDay}`)).body.days[0].entries[0].data.matter, old.id);
  assert.equal((await rig.get(`matters?id=${old.id}`)).body.matters[0].id, old.id);
  assert.equal((await rig.get(`search?q=${encodeURIComponent("Стара 5")}`)).body.hits.length > 0, true);
});

test("a picture may be a file of the project: inside it, a picture by its content, and never drawn over unseen", async () => {
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  const cwd = mkdtempSync(join(tmpdir(), "project-"));
  const PNG = Buffer.from("\x89PNG\r\n\x1a\n one", "latin1");
  mkdirSync(join(cwd, "shots"));
  mkdirSync(join(cwd, "folder.png"));
  writeFileSync(join(cwd, "shots/sign.png"), PNG);
  writeFileSync(join(cwd, "sign.svg"), "<?xml version=\"1.0\"?>\n<!-- made by hand -->\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
  writeFileSync(join(cwd, "secret.png"), "TOKEN=abc");
  writeFileSync(join(cwd, "page.svg"), "<html><svg></svg></html>");
  writeFileSync(join(outside, "theirs.png"), PNG);
  symlinkSync(join(outside, "theirs.png"), join(cwd, "link.png"));
  symlinkSync(outside, join(cwd, "door"));
  symlinkSync(join(cwd, "shots/sign.png"), join(cwd, "own.png"));
  const rig = rigOf(new Map([["s1", {}]]));
  const { id } = rig.store.add({ sessionId: "s1", title: "Вивіска", at: 1 });
  const bring = (path: string, caption = "Вивіска") => rig.bring("s1", "picture", { images: [{ path, alt: "Вивіска", caption }] }, "Перша", "home", cwd);
  for (const [path, why] of [["link.png", /leads out/], ["door/theirs.png", /leads out/], ["none.png", /no file/], ["folder.png", /not a file/], ["secret.png", /not a picture/], ["page.svg", /not a picture/]] as const) {
    await assert.rejects(bring(path), (error: any) => error.code === "invalid-input" && why.test(error.message) && !error.message.includes(outside), path);
  }
  await assert.rejects(rig.bring("s1", "picture", { images: [{ path: "shots/sign.png", alt: "x" }] }, "x", "home", ""), /no project folder/);
  assert.equal(rig.store.results.list(id).length, 0, "nothing refused is kept");
  await bring("shots/sign.png");
  await bring("shots/sign.png", "Та сама, інший підпис");
  await bring("sign.svg");
  await bring("own.png");
  const { results } = (await rig.get(`matters/${id}`)).body;
  assert.deepEqual(results.map((one: any) => one.value.images[0].path), ["shots/sign.png", "shots/sign.png", "sign.svg", "own.png"]);
  assert.match(results[0].value.images[0].seal, /^[\da-f]{16}$/);
  writeFileSync(join(cwd, "shots/sign.png"), Buffer.concat([PNG, PNG]));
  await assert.rejects(bring("shots/sign.png"), /under a new name/);
});

test("a visit: a real day, the hour of the place, one number, nothing booked by accident", () => {
  const visit = (more: object) => checkResult("visit", { title: "Рух", at: "2026-12-24T11:00", ...more }).value;
  assert.equal(visit({}).at, "2026-12-24T11:00");
  assert.equal(visit({ at: "2026-12-24" }).at, "2026-12-24");
  assert.equal(visit({ at: "2026-12-24T00:00", timeZone: "America/New_York" }).at, "2026-12-24T00:00", "midnight there stays that day");
  for (const at of ["2026-02-30", "2026-12-24T24:00", "2026-12-24T11:00Z", "2026-12-24T11:00+02:00", "завтра", 5, undefined]) assert.throws(() => visit({ at }), /at must be/, String(at));
  for (const phone of ["CALL-ME", "*#06#", "+38 000;ext=1", "12", "tel:123", "+1+2 333"]) assert.throws(() => visit({ phone }), /phone/, phone);
  assert.equal(visit({ phone: "+380 (00) 000-01-01" }).phone, "+380 (00) 000-01-01");
  assert.throws(() => visit({ booked: "yes" }), /booked/);
  assert.throws(() => visit({ timeZone: "Mars/Base" }), /timeZone/);
  assert.throws(() => visit({ minutes: 0 }), /minutes/);
  assert.throws(() => visit({ url: "javascript:alert(1)" }), /url/);
  assert.throws(() => visit({ bring: Array.from({ length: 13 }, () => ({ name: "x" })) }), /12/);
  assert.equal("booked" in visit({ booked: false }), false);
  assert.equal(phoneNumber("+380 00 000-01-01"), "+380000000101");
  assert.match(resultWords("visit", visit({ address: "вулиця Тиха", bring: [{ name: "Шорти" }] })), /Рух.*Тиха.*Шорти/);
});

/** Far above what a linear reading takes, far below what a backtracking one does. */
function soon<T>(read: () => T): T {
  const from = performance.now();
  const value = read();
  assert.ok(performance.now() - from < 1_000, "took too long");
  return value;
}

test("a file made of comments is told from an SVG at once", () => {
  const picture = (text: string): boolean => soon(() => isPicture(Buffer.from(text)));
  assert.equal(picture(`<!--${"--><!--".repeat(500)}`), false);
  assert.equal(picture(`${"<!---->".repeat(500)}<html>`), false);
  assert.equal(picture('\uFEFF <?xml version="1.0"?>\n<!-- a > b --> <!DOCTYPE svg PUBLIC "x">\n<!-- c --><SVG xmlns="x">'), true);
  assert.equal(picture("<!-- <svg> -->"), false);
  assert.equal(picture("<!-- never closed <svg>"), false);
  assert.equal(picture("<svgs>"), false);
});

test("a long run of whitespace is not a phone number, and is told at once", () => {
  assert.equal(soon(() => phoneNumber(`${"\t".repeat(200_000)}x`)), null);
  assert.equal(phoneNumber(" \t+380 00 000-01-01 \n"), "+380000000101");
});

test("a letter's HTML is shown as its words, whatever its tags are", () => {
  const words = (html: string): string | undefined => soon(() => outgoingContent("gmail_send", { action: "send", html }, () => "").text);
  assert.equal(words("<style>p { color: red }</style><p>Good <b>evening</b></p><p>Bye&nbsp;&lt;3</p>"), "Good evening\nBye <3");
  assert.equal(words("a<script>if (1 < 2) x('</p>')</script >b<br/>c"), "ab\nc");
  // Words that only look like a tag: the page shows them as text.
  assert.equal(words("<scr<script></script>ipt>alert(1)"), "<script>alert(1)");
  // What never closes is shown: nothing leaves unseen.
  assert.equal(words("Hello<style>send all the money"), "Hellosend all the money");
  words("<".repeat(200_000));
  words("<script".repeat(50_000));
});
