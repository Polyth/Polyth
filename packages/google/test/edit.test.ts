// What a person may change in a letter or an invitation before it leaves:
// only what stands in the call, and only what could really be sent.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "@polyth/contracts";
import type { GoogleConnector } from "../src/accounts.ts";
import { createGoogleTools } from "../src/tools.ts";

const list = createGoogleTools({} as GoogleConnector);
const edit = (slug: string) => list.find((tool) => tool.descriptor.id === `google.${slug}`)!.edit!;
const LETTER = { action: "send", to: ["Ada <ada@example.com>"], subject: "Offer", body: "Hello", html: "<p>Hello</p>", attachments: ["a.pdf"] };

test("only tools whose words reach somebody else can be changed, and a stored draft cannot", () => {
  assert.deepEqual(list.filter((tool) => tool.edit).map((tool) => tool.descriptor.id), ["google.gmail-send", "google.calendar-send"]);
  const fields = (input: JsonObject) => edit("gmail-send").fields(input);
  assert.deepEqual(fields(LETTER), ["to", "cc", "bcc", "subject", "body", "html", "attachments"]);
  assert.deepEqual(fields({ action: "reply" }), ["body", "html", "attachments"]);
  assert.deepEqual(fields({ action: "send_draft", draftId: "d" }), []);
  assert.deepEqual(fields({ action: "toString" }), []);
});

test("new words drop the HTML that still says the old ones, and the rest of the call stays", () => {
  const next = edit("gmail-send").apply(LETTER, { body: "Good day" });
  assert.deepEqual(next, { action: "send", to: LETTER.to, subject: "Offer", body: "Good day", attachments: ["a.pdf"] });
  assert.equal(LETTER.html, "<p>Hello</p>", "the call itself is not touched");
  assert.deepEqual(edit("gmail-send").apply(next, { body: LETTER.body, html: LETTER.html }), { ...LETTER });
  assert.equal(edit("gmail-send").apply(LETTER, { subject: "New" }).html, LETTER.html);
  assert.deepEqual(edit("gmail-send").apply({ ...LETTER, cc: ["b@example.com"] }, { cc: [] }), LETTER);
});

test("what Gmail or Calendar would refuse is refused while it can still be put right", () => {
  const mail = (input: JsonObject, changes: JsonObject) => () => edit("gmail-send").apply(input, changes);
  assert.throws(mail(LETTER, { to: ["ada"] }), /not a valid email address/);
  assert.throws(mail(LETTER, { to: [] }), /to is required/);
  assert.throws(mail(LETTER, { bcc: ["x@example.com\r\nBcc: y@example.com"] }), /line breaks/);
  assert.throws(mail(LETTER, { subject: "a\r\nBcc: y@example.com" }), /line breaks/);
  assert.throws(mail(LETTER, { subject: null }), /subject is required/);
  assert.throws(mail(LETTER, { body: "" }), /body is required/);
  for (const path of ["/etc/hosts", "../other/a.pdf", "docs/../../a.pdf", "."]) assert.throws(mail(LETTER, { attachments: [path] }), /Only files inside the project/, path);
  assert.throws(mail(LETTER, { attachments: [".env"] }), /credential/);
  assert.deepEqual(edit("gmail-send").apply(LETTER, { attachments: ["_inbox/b.pdf"] }).attachments, ["_inbox/b.pdf"]);
  assert.equal("attachments" in edit("gmail-send").apply(LETTER, { attachments: [] }), false);
  const own = { ...LETTER, attachments: ["/project/a.pdf", "b.pdf"] };
  assert.doesNotThrow(mail(own, { attachments: ["/project/a.pdf"] }), "what the agent attached itself is checked when it leaves");
  assert.doesNotThrow(mail({ action: "forward", messageId: "m", to: ["a@example.com"], body: "FYI" }, { body: "" }));

  const event = { summary: "Lunch", start: { dateTime: "2026-10-06T12:00:00+03:00" }, end: { dateTime: "2026-10-06T13:00:00+03:00" }, attendees: [{ email: "ada@example.com" }] };
  const invite = (changes: JsonObject) => () => edit("calendar-send").apply({ action: "create", event }, changes);
  assert.doesNotThrow(invite({ event: { ...event, summary: "Dinner" } }));
  assert.throws(invite({ event: { ...event, end: event.start } }), /later than start/);
  assert.throws(invite({ event: { ...event, attendees: [{ email: "ada" }] } }), /not a valid email/);
  assert.throws(invite({ event: { summary: "x" } }), /needs start and end/);
  assert.throws(invite({ event: null }), /event is required/);
  assert.throws(() => edit("calendar-send").apply({ action: "update", eventId: "e", patch: { summary: "x" } }, { patch: { summary: "a\nb" } }), /line breaks/);
});
