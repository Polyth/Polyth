// A letter as a person reads and changes it: its state from the chat's log and
// the run's record, what an edit changes in the call, which words are new.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, PermissionInputDto } from "@polyth/contracts";
import type { AgentRunLetterDto } from "@polyth/session/web-api";
import type { Leaving } from "@polyth/standing-chat";
import {
  freshWords, latestRequest, letterChanges, letterDraft, letterProblem, letterState, letterVersions, peopleOf, versionBefore, withField, type LetterDraft, type LetterFieldKey,
} from "../widgets/letterModel.ts";

const ZONE = "Europe/Kyiv";
const record = (over: Partial<AgentRunLetterDto> = {}): AgentRunLetterDto => ({ id: "r1", request: "r1", tool: "google_gmail_send", to: ["ada@example.com"], subject: "Plan", state: "asked", at: 1, ...over });
const leaving = (state: Leaving["state"]): Leaving => ({ requestId: "r1", tool: "google_gmail_send", undo: "none", state });
const values = ({ fields }: LetterDraft): Record<string, string> => Object.fromEntries(fields.map(({ key, value }) => [key, value]));
const edited = (dto: Pick<PermissionInputDto, "input" | "editable">, changes: Partial<Record<LetterFieldKey, string>>): JsonObject =>
  letterChanges(dto, Object.entries(changes).reduce((draft, [key, value]) => withField(draft, key as LetterFieldKey, value), letterDraft(dto, ZONE)), ZONE);

const MAIL = { input: { action: "send", to: ["Ada <ada@example.com>", "bob@example.com"], subject: "Plan", body: "Hello\nthere", attachments: ["docs/a.pdf"] }, editable: ["to", "cc", "bcc", "subject", "body", "html", "attachments"] };
const EVENT = { summary: "Lunch", start: { dateTime: "2026-12-24T13:00:00+02:00" }, end: { dateTime: "2026-12-24T14:00:00+02:00" }, location: "Corner", attendees: [{ email: "ada@example.com", optional: true }], colorId: "3" };

test("a letter is followed through every rewriting to the request it stands behind now", () => {
  const log = [{ requestId: "r1", status: "resolved" as const, revise: "Shorter" }, { requestId: "other", status: "pending" as const }, { requestId: "r2", status: "resolved" as const, revises: "r1", revise: "Warmer" }, { requestId: "r3", status: "pending" as const, revises: "r2" }];
  assert.equal(latestRequest(log, { id: "r1", request: "r2" })?.requestId, "r3");
  assert.equal(latestRequest(log.slice(2), { id: "r1", request: "r2" })?.requestId, "r3", "also when the log begins later");
  assert.equal(latestRequest(log, { id: "x", request: "x" }), undefined);
});

test("its state is the chat's log while the run works, and the record's own once it is over", () => {
  const pending = { requestId: "r1", status: "pending" as const };
  const over = { requestId: "r1", status: "resolved" as const };
  assert.equal(letterState(record(), pending, leaving("open"), true), "open");
  assert.equal(letterState(record(), pending, leaving("held"), true), "held");
  assert.equal(letterState(record(), over, leaving("gone"), true), "sent");
  assert.equal(letterState(record(), over, leaving("unknown"), true), "unknown");
  assert.equal(letterState(record(), over, null, true), "dropped");
  assert.equal(letterState(record(), { ...over, revise: "Shorter" }, null, true), "rewriting");
  assert.equal(letterState(record({ state: "dropped" }), { ...over, revise: "Shorter" }, null, true), "dropped", "the agent went on without writing it again");
  assert.equal(letterState(record(), undefined, null, true), "loading");
  assert.equal(letterState(record({ state: "rewriting" }), undefined, null, true), "rewriting");
  assert.equal(letterState(record({ state: "leaving" }), undefined, null, false), "unknown", "nobody saw its end: it is never called sent");
  assert.equal(letterState(record(), pending, leaving("open"), false), "dropped", "a run that is over sends nothing");
  assert.equal(letterState(record({ state: "sent" }), undefined, null, false), "sent");
});

test("only what was changed goes to the server, whole and in the tool's own form", () => {
  assert.deepEqual(values(letterDraft(MAIL, ZONE)), { to: "Ada <ada@example.com>, bob@example.com", subject: "Plan", body: "Hello\nthere" });
  assert.deepEqual(edited(MAIL, {}), {});
  assert.deepEqual(edited(MAIL, { subject: " New   plan " }), { subject: "New plan" });
  assert.deepEqual(edited(MAIL, { to: "\"Doe, Jane\" <jane@example.com>; bob@example.com," }), { to: ["\"Doe, Jane\" <jane@example.com>", "bob@example.com"] });
  assert.deepEqual(edited(MAIL, { body: "Hello\n\n  there  \n" }), { body: "Hello\n\n  there" });
  assert.deepEqual(letterChanges(MAIL, { ...letterDraft(MAIL, ZONE), files: [] }, ZONE), { attachments: [] });
  const reply = { input: { action: "reply", messageId: "m", body: "Yes" }, editable: ["body", "html", "attachments"] };
  assert.deepEqual(letterDraft(reply, ZONE), { fields: [{ key: "body", sort: "words", value: "Yes" }], files: [] });
  assert.deepEqual(letterDraft({ input: { action: "send_draft", draftId: "d" }, editable: [] }, ZONE), { fields: [], files: null });
});

test("an invitation keeps what was not touched; its times are changed in the zone they are shown in", () => {
  const dto = { input: { action: "create", event: EVENT }, editable: ["event"] };
  assert.deepEqual(values(letterDraft(dto, ZONE)), { what: "Lunch", start: "2026-12-24T13:00", end: "2026-12-24T14:00", where: "Corner", guests: "ada@example.com", about: "" });
  assert.deepEqual(edited(dto, { what: "Dinner" }), { event: { ...EVENT, summary: "Dinner" } });
  assert.deepEqual(edited(dto, { start: "2026-12-24T18:30" }), { event: { ...EVENT, start: { dateTime: "2026-12-24T18:30:00", timeZone: ZONE }, end: { dateTime: "2026-12-24T19:30:00", timeZone: ZONE } } }, "the end keeps its distance");
  assert.deepEqual(edited(dto, { guests: "ADA@example.com, Bob <bob@example.com>" }), { event: { ...EVENT, attendees: [EVENT.attendees[0], { email: "bob@example.com" }] } }, "a guest who stays keeps what was said of them");
  assert.equal("location" in (edited(dto, { where: "" }).event as object), false);
  const own = { ...EVENT, start: { dateTime: "2026-12-24T13:00:00", timeZone: "America/New_York" }, end: { dateTime: "2026-12-24T14:00:00", timeZone: "America/New_York" } };
  assert.deepEqual((edited({ ...dto, input: { event: own } }, { end: "2026-12-24T15:00" }).event as JsonObject).end, { dateTime: "2026-12-24T15:00:00", timeZone: "America/New_York" });
  const days = { ...dto, input: { event: { summary: "Trip", start: { date: "2026-12-30" }, end: { date: "2027-01-02" } } } };
  assert.equal(values(letterDraft(days, ZONE)).end, "2027-01-01", "a whole day is told by its last day");
  assert.deepEqual((edited(days, { start: "2026-12-31" }).event as JsonObject).end, { date: "2027-01-03" });
  const patch = { input: { action: "update", eventId: "e", patch: { location: "Corner" } }, editable: ["patch"] };
  assert.deepEqual(values(letterDraft(patch, ZONE)), { where: "Corner" });
  assert.deepEqual(edited(patch, { where: "" }), { patch: { location: "" } }, "a change says none with empty words");
});

test("what would be refused is told beside its field", () => {
  const problem = (dto: Pick<PermissionInputDto, "input" | "editable">, key: LetterFieldKey, value: string) => letterProblem(withField(letterDraft(dto, ZONE), key, value), dto.input.action);
  assert.equal(letterProblem(letterDraft(MAIL, ZONE), "send"), null);
  assert.deepEqual(problem(MAIL, "to", "ada@example.com, bob"), { key: "to", what: "address", value: "bob" });
  assert.deepEqual(problem(MAIL, "to", " , "), { key: "to", what: "empty" });
  assert.deepEqual(problem(MAIL, "body", "  "), { key: "body", what: "empty" });
  assert.equal(problem({ input: { ...MAIL.input, action: "forward" }, editable: ["to", "body"] }, "body", ""), null, "a letter is passed on without a word");
  const invite = { input: { action: "create", event: EVENT }, editable: ["event"] };
  assert.deepEqual(problem(invite, "end", "2026-12-24T13:00"), { key: "end", what: "order" });
  assert.deepEqual(problem(invite, "start", ""), { key: "start", what: "empty" });
  assert.deepEqual(peopleOf("a@example.com;b@example.com"), ["a@example.com", "b@example.com"]);
});

test("its versions are told newest first, each by where it came from", () => {
  const dto = { requestId: "r2", tool: "t", revision: 3, editable: ["body"], input: { to: ["a@example.com"], body: "Two" }, current: 1, versions: [
    { by: "agent" as const, at: 1, input: { body: "One" } }, { by: "agent" as const, words: "Shorter", at: 2, input: { body: "Two" } }, { by: "person" as const, at: 3, input: { body: "Three" } }] };
  assert.deepEqual(letterVersions(dto).map(({ index, sort, words, current }) => [index, sort, words, current]), [[2, "person", undefined, false], [1, "words", "Shorter", true], [0, "first", undefined, false]]);
  assert.deepEqual(versionBefore(dto), { to: ["a@example.com"], body: "One" });
  assert.equal(versionBefore({ ...dto, current: 2 }), null, "the person knows what they wrote");
  assert.equal(versionBefore({ ...dto, current: 0 }), null);
});

test("new words are marked in stretches, a text that is new throughout is not", () => {
  const fresh = (before: string, now: string) => freshWords(before, now).filter((part) => part.fresh).map(({ text }) => text);
  assert.deepEqual(fresh("Hello! I send the plan, it is attached. Write when you can.", "Hello! The plan is attached. Please look and answer by 11:00."), ["Please look and answer by 11:00."]);
  assert.deepEqual(fresh("One two three", "One two three"), []);
  assert.deepEqual(fresh("One two three", "Quite another text"), []);
  assert.deepEqual(fresh("a b", "a b\n\nc d"), ["c d"]);
  const now = "A  b\n c d";
  assert.equal(freshWords("A c", now).map(({ text }) => text).join(""), now, "nothing of the text is lost");
  const long = Array.from({ length: 5_000 }, (_, index) => `w${index}`).join(" ");
  assert.deepEqual(fresh(long, `${long} more`), ["more"]);
});
