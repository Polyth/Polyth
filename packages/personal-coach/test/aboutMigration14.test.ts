import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCoachStore } from "../src/index.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "polyth-coach-migrate14-")), "coach.db");

test("schema v13 → v14 keeps every row, widens the fact state and adds cheers, holds and keepSensitive", () => {
  const path = file();
  const at = Date.parse("2030-01-10T10:00:00Z");
  const before = createCoachStore(path, { now: () => at });
  const goal = before.createGoal({ title: "Keep me" });
  const fact = before.rememberAbout({ topic: "sleep", text: "Спиш 7 годин", source: "person" });
  const routine = before.createRoutine({ title: "Ходьба", cadence: { kind: "daily" } });
  const offer = before.createProposal({ type: "goal", payload: { title: "Walk" } });
  before.close();

  // Take the file back to the exact v13 shape: no v14 tables/columns and the old fact CHECK.
  const raw = new DatabaseSync(path);
  raw.exec(`
    DROP TABLE coach_cheers;
    DROP TABLE coach_holds;
    DROP INDEX IF EXISTS idx_coach_practice_results_created;
    DROP INDEX IF EXISTS idx_coach_measure_entries_created;
    DROP INDEX IF EXISTS idx_coach_checkins_created;
    DROP INDEX IF EXISTS idx_coach_weeks_created;
    DROP INDEX IF EXISTS idx_coach_proposals_created;
    DROP INDEX IF EXISTS idx_coach_about_created;
    DROP INDEX IF EXISTS idx_coach_outreach_sent;
    ALTER TABLE coach_profile DROP COLUMN keep_sensitive;
    ALTER TABLE coach_proposals DROP COLUMN replaced_by;
    CREATE TABLE coach_about_v13 (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      text TEXT NOT NULL,
      avoid TEXT,
      since TEXT,
      state TEXT NOT NULL CHECK (state IN ('now','past')),
      source TEXT NOT NULL CHECK (source IN ('talk','start','person')),
      session_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO coach_about_v13 (id, topic, text, avoid, since, state, source, session_id, created_at, updated_at)
      SELECT id, topic, text, avoid, since, state, source, session_id, created_at, updated_at FROM coach_about;
    DROP TABLE coach_about;
    ALTER TABLE coach_about_v13 RENAME TO coach_about;
    CREATE INDEX idx_coach_about_topic ON coach_about(topic, created_at DESC);
    CREATE INDEX idx_coach_about_state ON coach_about(state, created_at DESC);
    PRAGMA user_version = 13;
  `);
  raw.close();

  const store = createCoachStore(path, { now: () => at });
  assert.equal(store.listProposals()[0]!.replacedBy, undefined, "an old suggestion was replaced by nothing");
  const newer = store.createProposal({ type: "goal", payload: { title: "Walk more" }, replaces: offer.id });
  assert.equal(store.listProposals().find((one) => one.id === offer.id)!.replacedBy, newer.id);
  const version = (): number => {
    const db = new DatabaseSync(path);
    const value = Number((db.prepare("PRAGMA user_version").get() as unknown as { user_version: number }).user_version);
    db.close();
    return value;
  };
  assert.equal(version(), 14);
  assert.equal(store.getGoal(goal.id)?.title, "Keep me");
  assert.equal(store.getAbout(fact.id)?.text, "Спиш 7 годин");
  assert.equal(store.profile().keepSensitive, "ask");
  assert.equal(store.getRoutine(routine.id)?.title, "Ходьба");
  // The new state is accepted and the new tables work.
  const asked = store.rememberAbout({ topic: "conditions", text: "Болить коліно", source: "talk", sessionId: "s" });
  assert.equal(asked.state, "asked");
  assert.deepEqual(store.listCheers(), []);
  assert.equal(store.cheerForDay("2030-01-10"), undefined);
  const cheer = store.createCheer({ dateKey: "2030-01-10", phraseId: "record", text: "Новий рекорд", aboutDay: "2030-01-10" });
  assert.equal(cheer.text, "Новий рекорд");
  store.holdPractices({ itemIds: [routine.id], scope: "today", reason: "щоб коліно відпочило", dateKey: "2030-01-10" });
  assert.equal(store.listPracticeHolds({ activeOnly: true }).length, 1);
  const revision = store.revision();
  store.close();

  const again = createCoachStore(path, { now: () => at });
  assert.equal(version(), 14);
  assert.equal(again.revision(), revision, "reopening at v14 is a no-op");
  assert.equal(again.getAbout(asked.id)?.state, "asked");
  assert.equal(again.listCheers().length, 1);
  again.close();
});

test("a store that was at version 14 before strong pain had its mark gets it when it is opened", () => {
  const path = file();
  createCoachStore(path).close();
  const db = new DatabaseSync(path);
  db.exec("ALTER TABLE coach_holds DROP COLUMN whole; INSERT INTO coach_holds (id, item_id, scope, date_key, reason, doctor, created_at) VALUES ('h', 'a', 'until_better', '2026-12-01', 'a doctor', 1, 1)");
  db.close();
  const store = createCoachStore(path);
  store.holdPractices({ itemIds: ["b"], scope: "until_better", reason: "strong pain", dateKey: "2026-12-21", reviewOn: "2026-12-22", whole: true });
  assert.deepEqual(store.listPracticeHolds().map(({ itemId, doctor, whole }) => [itemId, doctor, whole]), [["b", undefined, true], ["a", true, undefined]]);
  store.close();
});
