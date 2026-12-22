// What an outgoing call is about: names for the person who lets it out, read
// with the same account and checks as the call, and nothing written.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import type { JsonObject } from "@polyth/contracts";
import type { GoogleConnector } from "../src/accounts.ts";
import { createGoogleClient, googleError } from "../src/http.ts";
import { createGoogleTools } from "../src/tools.ts";

type Answer = unknown | ((url: URL) => unknown);
const refuse = (status: number, reason: string) => new Response(
  JSON.stringify({ error: { code: status, message: reason, errors: [{ reason }] } }),
  { status, headers: { "content-type": "application/json" } },
);

/** Tools over a client that answers by path suffix; anything else is a 404. */
function tools(answers: Record<string, Answer>, capabilities = ["gmail.send", "gmail.write", "calendar.write", "drive.write"]) {
  const seen: Array<{ method: string; path: string; body: string }> = [];
  const client = createGoogleClient({
    tokens: { accessToken: async () => "token" },
    fetch: async (input, init) => {
      const url = new URL(input);
      seen.push({ method: init.method ?? "GET", path: decodeURIComponent(url.pathname), body: init.body instanceof Blob ? await init.body.text() : String(init.body ?? "") });
      const key = Object.keys(answers).find((suffix) => decodeURIComponent(url.pathname).endsWith(suffix));
      if (!key) return refuse(404, "notFound");
      const answer = answers[key];
      const value = typeof answer === "function" ? (answer as (url: URL) => unknown)(url) : answer;
      return value instanceof Response ? value : new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const account = { id: "1", email: "ada@example.com", enabled: true, capabilities };
  const connector = {
    resolveAccount: (_space: string, actor: string | undefined, capability: string) => {
      if (actor !== "usr_1") return googleError("not-connected", "Connect your Google account");
      if (!capabilities.includes(capability)) return googleError("insufficient-scope", "Not authorized");
      return { owner: "usr_1", account };
    },
    client: () => client,
  } as unknown as GoogleConnector;
  const list = createGoogleTools(connector);
  const ctx = { sessionId: "s", projectId: "p", cwd: tmpdir(), spaceId: "spc_a", actorUserId: "usr_1" };
  const find = (slug: string) => list.find((tool) => tool.descriptor.id === `google.${slug}`)!;
  return { seen, list, find, ctx, about: (slug: string, input: JsonObject) => find(slug).about!(input, ctx) };
}

const b64 = (text: string) => Buffer.from(text).toString("base64url");
const mail = (id: string, headers: Record<string, string>, body = "Words", files: string[] = []) => ({
  id, threadId: "t1", labelIds: [], snippet: "", internalDate: "1760000000000",
  payload: {
    mimeType: "multipart/mixed",
    headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
    parts: [
      { partId: "0", mimeType: "text/plain", filename: "", headers: [], body: { size: body.length, data: b64(body) } },
      ...files.map((filename, i) => ({
        partId: String(i + 1), mimeType: "application/pdf", filename,
        headers: [{ name: "Content-Disposition", value: `attachment; filename="${filename}"` }], body: { size: 3, data: b64("pdf") },
      })),
    ],
  },
});
const sentMail = (body: string) => {
  const raw = (JSON.parse(body) as { raw?: string }).raw;
  return Buffer.from(raw ?? "", "base64url").toString();
};

const code = (expected: string) => (error: { code?: string }) => error.code === expected;

test("a reply names exactly the addresses it is then sent to", async () => {
  const h = tools({
    "/messages/m1": mail("m1", { From: "=?UTF-8?B?0JbQsNC90L3QsA==?= <jo@example.test>", To: "ada@example.com, Bo <bo@example.test>", Cc: "cy@example.test", Subject: "Plan", "Message-ID": "<x@y>" }),
    "/messages/send": { id: "s1", threadId: "t1", labelIds: [] },
  });
  const input = { action: "reply", messageId: "m1", replyAll: true, body: "Yes", cc: ["di@example.test"], bcc: ["ed@example.test"] };
  assert.deepEqual(await h.about("gmail-send", input), {
    to: ["Жанна <jo@example.test>"],
    cc: ["Bo <bo@example.test>", "cy@example.test", "di@example.test"],
    bcc: ["ed@example.test"],
    subject: "Re: Plan",
  });
  assert.ok(h.seen.every((one) => one.method === "GET"), "it only reads");
  await h.find("gmail-send").execute!(input, h.ctx);
  const raw = sentMail(h.seen.findLast((one) => one.method === "POST")!.body);
  for (const address of ["jo", "bo", "cy", "di", "ed"]) assert.match(raw, new RegExp(`${address}@example\\.test`));
  assert.match(raw, /^Subject: Re: Plan/m);
});

test("a forward shows the original words and file names that it sends", async () => {
  const h = tools({ "/messages/m1": mail("m1", { From: "jo@example.test", To: "ada@example.com", Subject: "Plan" }, "Original words", ["plan.pdf"]) });
  const input = { action: "forward", messageId: "m1", to: ["bo@example.test"], body: "See below" };
  const about = await h.about("gmail-send", input);
  assert.deepEqual([about.to, about.subject, about.files, about.mark], [["bo@example.test"], "Fwd: Plan", ["plan.pdf"], undefined]);
  assert.match(about.text!, /^See below\n\n-+ Forwarded message[\s\S]*Original words$/);
  assert.deepEqual((await h.about("gmail-send", { ...input, includeAttachments: false })).files, []);
  assert.deepEqual(await h.about("gmail-send", { action: "send", to: ["x@example.test"], subject: "s", body: "b" }), {});
});

test("a draft is shown whole, a huge one says it was cut, and its mark is its message", async () => {
  let body = "Dear Bo";
  let id = "m1";
  const h = tools({ "/drafts/d1": () => ({ id: "d1", message: mail(id, { To: "Bo <bo@example.test>", Cc: "cy@example.test", Bcc: "di@example.test", Subject: "Offer" }, body, ["offer.pdf"]) }) });
  const read = () => h.about("gmail-send", { action: "send_draft", draftId: "d1" });
  assert.deepEqual(await read(), {
    to: ["Bo <bo@example.test>"], cc: ["cy@example.test"], bcc: ["di@example.test"], subject: "Offer", text: "Dear Bo", files: ["offer.pdf"], mark: "m1",
  });
  body = "x".repeat(300_000);
  id = "m2";
  const huge = await read();
  assert.deepEqual([huge.more, huge.mark], [true, "m2"]);
  assert.ok(huge.text!.length <= 200_100);
});

test("an event is named with its guests, and with how many of them are told", async () => {
  const event = {
    id: "e1", etag: "\"7\"", status: "confirmed", summary: "Sync", location: "Room 1", recurringEventId: "series",
    start: { dateTime: "2026-10-07T09:00:00+03:00" }, end: { dateTime: "2026-10-07T10:00:00+03:00" },
    attendees: [{ email: "ada@example.com", self: true }, { email: "bo@example.test", displayName: "Bo" }, { email: "cy@example.test" }, { email: "room@example.test", resource: true }],
  };
  const h = tools({ "/events/e1": event });
  const told = async (slug: string, input: JsonObject) => (await h.about(slug, { eventId: "e1", ...input })).event?.told;
  assert.deepEqual(await h.about("calendar-delete", { eventId: "e1" }), {
    event: { title: "Sync", start: "2026-10-07T09:00:00+03:00", end: "2026-10-07T10:00:00+03:00", where: "Room 1", guests: ["Bo <bo@example.test>", "cy@example.test"], told: 0, repeats: "occurrence" },
    mark: "\"7\"",
  });
  assert.equal(await told("calendar-delete", { sendUpdates: "all" }), 2);
  assert.equal(await told("calendar-delete", { sendUpdates: "externalOnly" }), undefined);
  assert.equal(await told("calendar-send", { action: "update", addAttendees: [{ email: "di@example.test" }, { email: "BO@example.test" }] }), 3);
  assert.equal(await told("calendar-send", { action: "respond", response: "declined" }), undefined);
  assert.deepEqual(await h.about("calendar-send", { action: "create", event: {} }), {});
  assert.ok(h.seen.every((one) => one.method === "GET"));
});

test("a file is named with its folder and who has it; what may not be seen is said to be missing", async () => {
  const answers: Record<string, Answer> = {
    "/files/f1/permissions": { permissions: [
      { id: "p1", type: "user", role: "owner", emailAddress: "ada@example.com", displayName: "Ada" },
      ...Array.from({ length: 11 }, (_, i) => ({ id: `q${i}`, type: "user", role: "reader", emailAddress: `u${i}@example.test` })),
      { id: "any", type: "anyone", role: "reader" },
    ] },
    "/files/f1": { id: "f1", name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet", parents: ["dir"], version: "41", owners: [{ displayName: "Ada", emailAddress: "ada@example.com" }] },
    "/files/dir": { id: "dir", name: "Finance", mimeType: "application/vnd.google-apps.folder" },
    "/files/team": { id: "team", name: "Team", mimeType: "application/vnd.google-apps.folder" },
  };
  const h = tools(answers);
  const about = await h.about("drive-delete", { fileId: "f1" });
  assert.deepEqual(about.file, { name: "Budget", kind: "spreadsheet", folder: "Finance", owner: "ada@example.com" });
  assert.deepEqual([about.access?.count, about.access?.names.length, about.access?.anyone, about.mark, about.more], [12, 10, true, "41", undefined]);
  assert.deepEqual((await h.about("drive-share", { action: "unshare", fileId: "f1", permissionId: "q3" })).to, ["u3@example.test"]);
  assert.equal((await h.about("drive-share", { action: "move", fileId: "f1", folderId: "team" })).file?.into, "Team");
  assert.equal((await h.about("drive-upload", { path: "a.csv", fileId: "f1" })).file?.name, "Budget");
  assert.equal((await h.about("drive-write", { action: "trash", fileId: "f1" })).file?.name, "Budget");
  assert.deepEqual(await h.about("drive-write", { action: "create_folder", name: "New" }), {});
  assert.deepEqual(await h.about("drive-upload", { path: "a.csv" }), {});
  // Somebody writing in a file does not stop it from being shared; a new name or a new reader does.
  const markOf = async (slug: string, input: JsonObject) => (await h.about(slug, { fileId: "f1", ...input })).mark;
  const file = answers["/files/f1"] as JsonObject;
  const share = await markOf("drive-share", { action: "share" });
  answers["/files/f1"] = { ...file, version: "42" };
  assert.ok(share);
  assert.equal(await markOf("drive-share", { action: "share" }), share);
  assert.equal(await markOf("drive-delete", {}), "42");
  assert.equal(await markOf("drive-upload", { path: "a.csv" }), "42");
  answers["/files/f1"] = { ...file, name: "Budget 2" };
  assert.notEqual(await markOf("drive-share", { action: "share" }), share);
  answers["/files/f1"] = file;
  const people = answers["/files/f1/permissions"] as { permissions: JsonObject[] };
  answers["/files/f1/permissions"] = { permissions: people.permissions.slice(1) };
  assert.notEqual(await markOf("drive-share", { action: "share" }), share);
  delete answers["/files/dir"];
  answers["/files/f1/permissions"] = () => refuse(403, "insufficientFilePermissions");
  const partial = await h.about("drive-delete", { fileId: "f1" });
  assert.deepEqual([partial.file?.name, partial.file?.folder, partial.access, partial.more], ["Budget", undefined, undefined, true]);
  assert.ok(h.seen.every((one) => one.method === "GET"));
});

test("no right to read, no such thing, another person: no answer, and nothing is asked for", async () => {
  const calls: Array<[string, JsonObject]> = [
    ["gmail-send", { action: "reply", messageId: "x", body: "b" }], ["gmail-send", { action: "forward", messageId: "x", to: ["bo@example.test"] }],
    ["gmail-send", { action: "send_draft", draftId: "x" }], ["calendar-send", { action: "update", eventId: "x" }],
    ["calendar-delete", { eventId: "x" }], ["drive-share", { action: "share", fileId: "x" }],
    ["drive-delete", { fileId: "x" }], ["drive-upload", { path: "a", fileId: "x" }],
  ];
  const missing = tools({});
  const scopeless = tools({ "/x": () => refuse(403, "ACCESS_TOKEN_SCOPE_INSUFFICIENT") });
  const unauthorized = tools({}, []);
  for (const [slug, input] of calls) {
    await assert.rejects(missing.about(slug, input), code("not-found"), slug);
    await assert.rejects(scopeless.about(slug, input), code("insufficient-scope"), slug);
    await assert.rejects(unauthorized.about(slug, input), code("insufficient-scope"), slug);
    await assert.rejects(missing.find(slug).about!(input, { ...missing.ctx, actorUserId: "usr_2" }), code("not-connected"), slug);
    await assert.rejects(missing.find(slug).about!(input, { ...missing.ctx, spaceId: undefined }), code("permission-denied"), slug);
  }
  assert.equal(unauthorized.seen.length, 0);
  for (const { descriptor, about } of missing.list) {
    assert.equal(Boolean(about), Boolean(descriptor.outgoing), descriptor.id);
    assert.equal("about" in descriptor, false);
  }
});
