import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { createCoachStore } from "../src/index.ts";
import { personalCoachAboutRoutes } from "../src/aboutRoutes.ts";
import { buildCoachContext } from "../src/context.ts";
import { buildCoachStateBlock } from "../src/thread.ts";
import { bookRecords } from "../src/book.ts";
import { scoped } from "./projectHarness.ts";

const space: SpaceContext = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: "/tmp/space-a" };

function setup() {
  const clock = { t: Date.parse("2030-01-01T10:00:00Z") };
  const store = createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-sensitive-")), "coach.db"), { now: () => clock.t });
  const route: RouteHandler = personalCoachAboutRoutes({
    coachProject: async () => ({ id: "coach-1" }),
    forProject: async () => store,
  });
  const call = async (target: string, method: string, input: Record<string, unknown> = {}) => {
    let status = 0;
    let value: unknown;
    const { url, body } = scoped(target, method, input);
    await route({
      req: {} as never, res: {} as never, path: url.pathname, method, url,
      space, requireCapability: () => {},
      body: async () => body,
      json: (code: number, payload: unknown) => { status = code; value = payload; },
    } as never);
    return { status, value: value as any };
  };
  return { store, clock, call };
}

test("a passing sensitive mention is saved as asked; About, an answered ask and the always choice settle it at once", async () => {
  const h = setup();
  assert.equal(h.store.profile().keepSensitive, "ask");
  assert.equal((await h.call("/api/personal-coach/about", "GET")).value.keepSensitive, "ask");

  const passed = h.store.rememberAbout({ topic: "conditions", text: "Болить праве коліно", source: "talk" });
  assert.equal(passed.state, "asked");
  const medicine = h.store.rememberAbout({ topic: "medicines", text: "Приймаєш метформін", source: "talk", sessionId: "s" });
  assert.equal(medicine.state, "asked");
  const mind = h.store.rememberAbout({ topic: "mind", text: "Засинаєш після опівночі", source: "talk", sessionId: "s" });
  assert.equal(mind.state, "asked");
  assert.equal(h.store.rememberAbout({ topic: "sleep", text: "Спиш 7 годин", source: "talk" }).state, "now", "a non-sensitive topic settles now");

  assert.equal(h.store.rememberAbout({ topic: "conditions", text: "Кашель", source: "person" }).state, "now", "typed in About");
  assert.equal(h.store.rememberAbout({ topic: "conditions", text: "Нежить", source: "start" }).state, "now", "from start");
  assert.equal(h.store.rememberAbout({ topic: "conditions", text: "Головний біль", source: "talk" }).state, "asked");
  h.store.setAboutTopic("conditions", "never");
  assert.equal(h.store.rememberAbout({ topic: "conditions", text: "Ще один симптом", source: "talk" }).state, "asked", "a new fact resets the closed topic");

  // An open ask on the topic settles the reply at once.
  h.store.ask({ topic: "conditions", question: "Що болить?" });
  assert.equal(h.store.rememberAbout({ topic: "conditions", text: "Ниє поперек", source: "talk" }).state, "now");
  h.store.closeAsk(h.store.openAsk()!.id, "passed");
  assert.equal(h.store.rememberAbout({ topic: "conditions", text: "Пече під лопаткою", source: "talk" }).state, "now", "a just-answered ask settles it");

  // Choosing to be asked no more saves sensitive mentions at once.
  assert.equal((await h.call("/api/personal-coach/about/choice", "PUT", { keepSensitive: "always" })).value.keepSensitive, "always");
  assert.equal(h.store.profile().keepSensitive, "always");
  assert.equal(h.store.rememberAbout({ topic: "mind", text: "Тривожно ввечері", source: "talk" }).state, "now");
  await assert.rejects(() => h.call("/api/personal-coach/about/choice", "PUT", { keepSensitive: "sometimes" }), (error: { code?: string }) => error.code === "invalid-input");
  h.store.close();
});

test("context respects a pending fact as pending, and the state block carries its limit", () => {
  const h = setup();
  const knee = h.store.rememberAbout({ topic: "conditions", text: "Болить праве коліно", avoid: "без стрибків", source: "talk", sessionId: "s" });
  const mind = h.store.rememberAbout({ topic: "mind", text: "Засинаєш після опівночі", source: "talk", sessionId: "s" });
  const ctx = JSON.parse(buildCoachContext(h.store, { now: h.clock.t })) as any;
  const guard = ctx.about.guards.find((item: any) => item.id === knee.id);
  assert.equal(guard.pending, true);
  assert.equal(guard.text, "Болить праве коліно");
  const known = ctx.about.known.find((item: any) => item.id === mind.id);
  assert.equal(known.pending, true);
  const block = buildCoachStateBlock(h.store, h.clock.t);
  assert.ok(block.includes("Болить праве коліно; без стрибків"));
  h.store.close();
});

test("unanswered pending facts are deleted silently after 14 days", () => {
  const h = setup();
  const fact = h.store.rememberAbout({ topic: "medicines", text: "Приймаєш метформін", source: "talk" });
  assert.equal(fact.state, "asked");
  h.clock.t += 13 * 24 * 3_600_000;
  assert.equal(h.store.getAbout(fact.id)?.state, "asked");
  const eventsBefore = h.store.listEvents().length;
  h.clock.t += 2 * 24 * 3_600_000;
  assert.equal(h.store.getAbout(fact.id), undefined);
  assert.deepEqual(h.store.listAbout(), []);
  assert.equal(h.store.listEvents().length, eventsBefore, "deletion is silent");
  h.store.close();
});

test("POST /about/:id/answer keeps or deletes, always sets the choice, and the book shows pending then forgotten", async () => {
  const h = setup();
  const kept = h.store.rememberAbout({ topic: "conditions", text: "Болить праве коліно", source: "talk", sessionId: "s" });
  const records = bookRecords(h.store, "UTC", 0, h.clock.t + 1);
  const factRecord = records.find((record) => record.kind === "fact") as any;
  assert.equal(factRecord.data.pending, true);
  assert.deepEqual(factRecord.data.facts.map((item: any) => item.state), ["asked"]);

  const answered = await h.call(`/api/personal-coach/about/${kept.id}/answer`, "POST", { keep: true });
  assert.equal(answered.status, 200);
  assert.equal(answered.value.state, "now");
  assert.equal(h.store.profile().keepSensitive, "ask", "keeping one does not change the choice");
  const afterKeep = bookRecords(h.store, "UTC", 0, h.clock.t + 1).find((record) => record.kind === "fact") as any;
  assert.equal(afterKeep.data.pending, false);
  assert.deepEqual(afterKeep.data.facts.map((item: any) => item.state), ["now"]);

  const deleted = h.store.rememberAbout({ topic: "mind", text: "Засинаєш після опівночі", source: "talk", sessionId: "s" });
  h.clock.t += 1000;
  const removed = await h.call(`/api/personal-coach/about/${deleted.id}/answer`, "POST", { keep: false, always: true });
  assert.equal(removed.status, 200);
  assert.equal(removed.value.forgotten, deleted.id);
  assert.equal(h.store.getAbout(deleted.id), undefined);
  assert.equal(h.store.profile().keepSensitive, "always");
  const all = bookRecords(h.store, "UTC", 0, h.clock.t + 1).filter((record) => record.kind === "fact") as any[];
  const forgotten = all.find((record) => record.data.forgotten === true);
  assert.ok(forgotten, "a forgotten fact is an empty forgotten record, never its words");
  assert.deepEqual(forgotten.data.facts, []);
  assert.equal(JSON.stringify(all).includes("Засинаєш"), false);

  await assert.rejects(() => h.call("/api/personal-coach/about/missing/answer", "POST", { keep: true }), (error: { code?: string }) => error.code === "not-found");
  await assert.rejects(() => h.call(`/api/personal-coach/about/${kept.id}/answer`, "POST", { keep: "yes" }), (error: { code?: string }) => error.code === "invalid-input");
  h.store.close();
});
