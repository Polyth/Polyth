// What leaves a matter: the words that stop it, its state, what the person
// sees of it before they press.
import test from "node:test";
import assert from "node:assert/strict";
import { isStop } from "../src/stopWords.ts";
import { leavingOf, secondsLeft, type LeavingCall, type LeavingRequest } from "../src/leaving.ts";
import { isThisLetter, nameOf, newFacts, outgoingContent, type OutgoingContent, type OutgoingKnown } from "../src/outgoing.ts";
import { wholeAnswer } from "../src/answers.ts";

test("words that begin with a stop freeze, and only those", () => {
  for (const words of ["стоп", "Стоп, не надсилай, там помилка", " «Зачекай» хвилинку", "ЗАЧЕКАЙТЕ!", "Не  надсилайте поки", "скасуй", "Скасуйте лист", "Stop!", "wait, wrong address", "Don’t send it", "do not send", "…cancel that"]) assert.equal(isStop(words), true, words);
  for (const words of ["", "стопка тарілок", "стоп-кадр", "зачекайло", "waiter", "wait-list", "cancelled orders", "stopping by", "Лист добрий, не надсилай копію", "надсилай", "не надсилаймо", "please stop"]) assert.equal(isStop(words), false, words);
});

const request = (over: Partial<LeavingRequest> = {}): LeavingRequest => ({ requestId: "r", tool: "google_gmail_send", status: "pending", outgoing: { undo: "none" }, ...over });
const call = (over: Partial<LeavingCall> = {}): LeavingCall => ({ tool: "mcp__polyth-agent-tools__google_gmail_send", status: "done", finishTime: 20, output: "sent", ...over });

test("each state is what the log says, and nothing is called sent before its end was seen", () => {
  assert.equal(leavingOf([], [], true), null);
  assert.equal(leavingOf([{ ...request(), outgoing: undefined } as never], [], true), null, "an ordinary permission leaves nothing");
  assert.equal(leavingOf([request()], [], true)!.state, "open");
  assert.deepEqual(leavingOf([request({ back: "late" })], [], true), { requestId: "r", tool: "google_gmail_send", undo: "none", state: "open", back: "late" });
  assert.deepEqual(leavingOf([request({ held: { until: 9 } })], [], true)!.until, 9);
  assert.equal(leavingOf([request({ held: { until: null } })], [], true)!.state, "stopped");
  const out = request({ status: "resolved", reply: "once", closedAt: 10 });
  assert.equal(leavingOf([out], [call({ finishTime: 5 })], true)!.state, "going", "an earlier call of the same tool proves nothing");
  assert.equal(leavingOf([out], [call({ status: "running", finishTime: undefined } as never)], false)!.state, "unknown");
  assert.deepEqual([leavingOf([out], [call()], true)!.state, leavingOf([out], [call()], true)!.at], ["gone", 20]);
  assert.equal(leavingOf([out], [call({ status: "error", error: "no such address" })], true)!.state, "failed");
  const says = (finishTime: number): LeavingCall => ({ tool: "mcp__polyth-agent-tools__agents_matter_say", status: "done", finishTime });
  assert.equal(leavingOf([out], [says(12), call()], false)!.told, undefined, "words from before it went are not newer");
  assert.equal(leavingOf([out], [call(), says(30)], false)!.told, true);
  assert.equal(leavingOf([out], [call({ status: "error", error: "mutation-outcome-unknown: x" })], true)!.state, "unknown");
  assert.equal(leavingOf([out], [call({ tool: "polyth_more_tools" })], true)!.state, "gone");
  assert.equal(leavingOf([request({ status: "resolved", reply: "reject", closedAt: 10 })], [call()], true), null);
});

test("of two that leave the sooner one comes first, and what waits comes after both", () => {
  const two = [request({ requestId: "a" }), request({ requestId: "b", held: { until: 9 } }), request({ requestId: "c", held: { until: 7 } })];
  assert.equal(leavingOf(two, [], true)!.requestId, "c");
  assert.equal(leavingOf(two.slice(0, 2), [], true)!.requestId, "b");
});

test("the last second is said until it is over", () => {
  assert.deepEqual([10_000, 9_001, 9_000, 1, 0, -5_000].map((left) => secondsLeft(100_000 + left, 100_000)), [10, 10, 9, 1, 0, 0]);
});

const say = ({ date, at }: { date?: string; at?: number }) => date ?? new Date(at!).toISOString();
const LETTER = { action: "send", to: ["Pottery <Pottery@example.com>"], subject: "Forty cups", body: "Good day!\n\nWe need forty." };

test("a letter: to whom, which way, what it says; what it does not tell is named", () => {
  const letter = outgoingContent("google_gmail_send", LETTER, say);
  assert.deepEqual(letter.facts.map(({ key }) => key), ["to", "way", "subject"]);
  assert.equal(letter.text, LETTER.body);
  assert.deepEqual(outgoingContent("google_gmail_send", { action: "reply", messageId: "m1", body: "Yes", replyAll: true }, say).missing, ["replyAll"]);
  assert.deepEqual(outgoingContent("google_gmail_send", { action: "send_draft", draftId: "d1" }, say).missing, ["draft"]);
  const both = outgoingContent("google_gmail_send", { ...LETTER, html: "<p>Another <b>text</b></p><script>x</script>" }, say);
  assert.match(both.text!, /Good day![\s\S]*Another text$/, "both bodies go, so both are seen");
  assert.equal(outgoingContent("google_gmail_send", { ...LETTER, html: "<p>Good day!</p><p>We need forty.</p>" }, say).text, LETTER.body);
  assert.deepEqual(outgoingContent("google_gmail_send", { ...LETTER, priority: "high" }, say).facts.at(-1), { name: "priority", value: "high" }, "nothing unknown is left out");
});

test("the letter on the page stands once only when it is the very same one", () => {
  const shown = { to: { name: "Pottery", address: "pottery@example.com" }, subject: "Forty cups", text: "Good day!\nWe need forty." };
  const same = (input: object, value: object = shown) => isThisLetter(outgoingContent("google_gmail_send", { ...LETTER, ...input } as never, say), value as never);
  assert.equal(same({}), true);
  for (const other of [{ bcc: ["x@example.com"] }, { to: ["pottery@example.com", "x@example.com"] }, { subject: "Fifty" }, { body: "Good day! We need fifty." }, { attachments: ["a.pdf"] }, { action: "reply", messageId: "m" }, { priority: "high" }]) assert.equal(same(other), false, JSON.stringify(other));
  assert.equal(same({}, { text: "Good day!" }), false);
});

test("an invitation, access, a deletion and any other tool: names and values, no raw input", () => {
  const invite = outgoingContent("google_calendar_send", { action: "create", event: { summary: "Kiln", start: { dateTime: "2026-12-24T10:00:00+02:00" }, end: { dateTime: "2026-12-24T11:00", timeZone: "Europe/Kyiv" }, attendees: [{ email: "a@example.com" }, { email: "b@example.com" }], recurrence: ["RRULE:FREQ=DAILY"] } }, say);
  assert.deepEqual(invite.facts.map(({ key, name, value }) => [key ?? name, value]), [
    ["what", "Kiln"], ["when", "2026-12-24T08:00:00.000Z – 2026-12-24 11:00, Europe/Kyiv"], ["guests", "a@example.com, b@example.com"], ["recurrence", "RRULE:FREQ=DAILY"], ["told", "2"],
  ]);
  assert.deepEqual(invite.missing, [], "Google writes to the guests unless it is told not to");
  assert.equal(outgoingContent("google_drive_share", { action: "share", fileId: "f", type: "anyone", role: "reader" }, say).facts.find(({ key }) => key === "to")!.value, "anyone");
  assert.equal(outgoingContent("google_drive_share", { action: "unshare", fileId: "f", permissionId: "p" }, say).act, "unshare");
  assert.deepEqual(outgoingContent("google_calendar_delete", { action: "delete", eventId: "e" }, say), { act: "remove", facts: [{ key: "what", value: "e" }], after: [], missing: ["event"] });
  const other = outgoingContent("shop_order", { supplierName: "Lad", rows: [{ what: "candles", count: 30 }, { what: "towels", count: 0 }], express: false, tags: ["a", "b"], note: null }, say);
  assert.deepEqual(other.facts.map(({ name, value }) => `${name}: ${value}`), ["supplier name: Lad", "rows 1, what: candles", "rows 1, count: 30", "rows 2, what: towels", "rows 2, count: 0", "express: false", "tags: a, b"]);
});

test("own words are the whole answer, by the ids of the question", () => {
  assert.deepEqual(wholeAnswer([{ id: "a", type: "single" }, { type: "multi" }, { id: "c", multiple: true }], "x"), { a: "x", q2: ["x"], c: ["x"] });
  assert.deepEqual(wholeAnswer([], "x"), { q1: "x" });
});

const told = ({ facts, after }: OutgoingContent) => [...facts, ...after].map(({ key, name, value, was, wait }) => `${key ?? name}${wait ? "?" : ""}: ${was !== undefined ? `${was} > ` : ""}${value}`);
const about = (tool: string, input: object, known?: OutgoingKnown) => outgoingContent(tool, input as never, say, known);

test("a letter told by numbers: to whom and what, once it was read", () => {
  const reply = { action: "reply", messageId: "m-1", replyAll: true, body: "Yes" };
  assert.deepEqual(told(about("google_gmail_send", reply, "reading")), ["to?: ", "cc?: ", "way: mail", "subject?: "]);
  const known = about("google_gmail_send", reply, { to: ["Olena <o@x.example>"], subject: "Cups" });
  assert.deepEqual(told(known), ["to: Olena <o@x.example>", "cc: ", "way: mail", "subject: Cups"], "the same places, and nobody else is told");
  assert.deepEqual([known.missing, known.text], [[], "Yes"]);
  assert.deepEqual(about("google_gmail_send", reply).missing, ["replyAll"]);
  const forward = about("google_gmail_send", { action: "forward", messageId: "m-1", to: "a@x.example", body: "See" }, { to: ["a@x.example"], subject: "Fwd: Cups", text: "Old words", files: ["a.pdf"], more: true });
  assert.deepEqual([told(forward), forward.text, forward.original, forward.missing, forward.more], [["to: a@x.example", "way: mail", "subject: Fwd: Cups", "files: a.pdf"], "See", "Old words", [], true]);
  const draft = { to: ["Pottery <pottery@example.com>"], subject: "Forty cups", text: "Good day!" };
  const letter = { to: { name: "Pottery", address: "pottery@example.com" }, subject: "Forty cups", text: "Good day!" };
  const same = (known: OutgoingKnown) => isThisLetter(about("google_gmail_send", { action: "send_draft", draftId: "d" }, known), letter);
  assert.deepEqual([same(draft), same("reading"), same(undefined), same({ ...draft, files: ["a.pdf"] }), same({ ...draft, more: true })], [true, false, false, false, false]);
});

test("an event told by its number: what it is, and only what changes beside what it was", () => {
  const event = { title: "Kiln", start: "2026-12-24", end: "2026-12-25", guests: ["a@x.example"], told: 2, repeats: "series" as const };
  assert.deepEqual(told(about("google_calendar_delete", { action: "delete", eventId: "e-1", sendUpdates: "all" }, { event })), ["what: Kiln", "when: 2026-12-24", "guests: a@x.example", "repeats: series", "told: 2"], "one whole day is one day");
  const patch = { action: "update", eventId: "e-1", patch: { location: "Yard", start: { date: "2026-12-26" }, end: { date: "2026-12-28" } }, addAttendees: [{ email: "b@x.example" }] };
  assert.deepEqual(told(about("google_calendar_send", patch, "reading")), ["what?: ", "when?: 2026-12-26 – 2026-12-27", "where?: Yard", "joins: b@x.example"]);
  assert.deepEqual(told(about("google_calendar_send", patch, { event })), ["what: Kiln", "when: 2026-12-24 > 2026-12-26 – 2026-12-27", "where:  > Yard", "joins: b@x.example", "guests: a@x.example", "repeats: series", "told: 2"]);
  assert.deepEqual(about("google_calendar_delete", { action: "delete", eventId: "e-1" }, { event: { ...event, told: 0 } }).missing, ["quiet"]);
  assert.deepEqual(told(about("google_calendar_send", { action: "respond", eventId: "e-1", response: "declined" }, { event })).slice(0, 2), ["answer: declined", "what: Kiln"]);
});

test("a file told by its number: its name and who has it; a number is never shown while a name may come", () => {
  const known = { file: { name: "Old prices", kind: "spreadsheet", folder: "Prices", owner: "me@x.example" }, access: { count: 12, names: ["A", "B"], anyone: true as const } };
  const trash = { action: "delete", fileId: "1xNumber" };
  assert.deepEqual(told(about("google_drive_delete", trash, known)), ["file: Old prices", "folder: Prices", "owner: me@x.example", "has: A, B"]);
  assert.equal(nameOf(known), "Old prices");
  for (const state of ["reading", "failed", known] as const) {
    for (const [tool, input] of [["google_drive_delete", trash], ["google_drive_share", { action: "move", fileId: "1xNumber", folderId: "1xNumber" }], ["google_drive_share", { action: "unshare", fileId: "1xNumber", permissionId: "1xNumber" }],
      ["google_calendar_delete", { action: "delete", eventId: "1xNumber" }], ["google_gmail_send", { action: "send_draft", draftId: "1xNumber" }]] as const) {
      if (state === known && tool !== "google_drive_delete") continue;
      assert.doesNotMatch(JSON.stringify(about(tool, input, state)), /1xNumber/, `${tool} ${JSON.stringify(state)}`);
    }
  }
  assert.deepEqual(told(about("google_drive_share", { action: "unshare", fileId: "f", permissionId: "p" }, { ...known, to: ["B"] })).slice(0, 2), ["file: Old prices", "to: B"]);
  assert.deepEqual(about("google_drive_share", { action: "unshare", fileId: "f", permissionId: "p" }, { ...known, more: true }).missing, ["who"]);
  assert.deepEqual(told(about("google_drive_share", { action: "move", fileId: "f", folderId: "t" }, { ...known, file: { ...known.file, into: "Archive" } })).slice(0, 2), ["file: Old prices", "into: Archive"]);
});

test("what changed while it waited is told apart from what did not", () => {
  const before = about("google_drive_delete", { fileId: "f" }, { file: { name: "Old prices", folder: "A" } });
  const now = about("google_drive_delete", { fileId: "f" }, { file: { name: "Old prices", folder: "B" } });
  assert.deepEqual([...newFacts(now.facts, before.facts), ...newFacts(now.after, before.after)].map(({ value }) => value), ["B"]);
});
