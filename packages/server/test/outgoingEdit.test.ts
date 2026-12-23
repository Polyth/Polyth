// A letter that waits may be changed by hand or sent back to be written
// differently. What a person sees is what goes, and any change needs a press.
import { test } from "node:test";
import assert from "node:assert/strict";
import { guardedSessionService } from "../src/accountGuardrails.ts";
import { OUTGOING_VERSIONS, OUTGOING_WORDS_MAX } from "../src/sessions/outgoingHold.ts";
import { DRAFT, resolved, settle, setup, standing } from "./support/outgoing.ts";

const said = (call: { answer(): { content?: Array<{ text?: string }> } | undefined }): string => call.answer()?.content?.map(({ text }) => text).join("\n") ?? "";

test("what a person wrote goes instead, the agent is told, and the log keeps no word of it", async (t) => {
  const h = await standing(t);
  const first = await h.sessions.permissionInput!(h.id, h.requestId);
  assert.deepEqual([first.revision, first.current, first.versions?.map(({ by }) => by)], [1, 0, ["agent"]]);
  assert.deepEqual(first.editable, ["to", "subject", "body"], "what is shown redacted cannot be put back into the call");
  const next = await h.sessions.editPermissionInput!(h.id, h.requestId, { input: { body: "Mine, word for word." } }, { userId: "u1" } as never);
  assert.deepEqual([next.revision, next.current, next.versions?.map(({ by }) => by)], [2, 1, ["agent", "person"]]);
  assert.equal(next.input.body, "Mine, word for word.");
  await h.hold(h.id, h.requestId, "start", undefined, { revision: 2 });
  h.clock.advance(10_000);
  await h.call.done;
  assert.deepEqual(h.ran, [{ ...DRAFT, body: "Mine, word for word." }]);
  assert.match(said(h.call), /changed this call by hand[^]*body[^]*Mine, word for word\.[^]*sent/);
  assert.doesNotMatch(said(h.call), /sk-aaaa/, "only what changed is told");
  assert.doesNotMatch(JSON.stringify((await h.events(h.id)).filter(({ type }) => type.startsWith("permission/"))), /word for word|to the last word/);
  assert.equal((await h.events(h.id)).filter(({ type }) => type === "permission/edited").length, 1);
});

test("untouched, it goes as the agent called it and nothing is said of it", async (t) => {
  const h = await standing(t);
  await h.sessions.editPermissionInput!(h.id, h.requestId, { input: { subject: "Other" } });
  await h.sessions.editPermissionInput!(h.id, h.requestId, { version: 0 });
  await h.hold(h.id, h.requestId, "start");
  h.clock.advance(10_000);
  await h.call.done;
  assert.deepEqual(h.ran, [DRAFT]);
  assert.equal(said(h.call), "sent");
});

test("a change during the ten seconds takes it back, and only a press on what is seen now lets it out", async (t) => {
  const h = await standing(t);
  await h.hold(h.id, h.requestId, "start", undefined, { revision: 1 });
  h.clock.advance(9_000);
  const next = await h.sessions.editPermissionInput!(h.id, h.requestId, { input: { subject: "Hello again" } });
  assert.equal(await h.heldOf(h.id, h.requestId), undefined);
  h.clock.advance(60_000);
  await settle();
  assert.equal(h.ran.length, 0);
  assert.equal(await h.code(h.hold(h.id, h.requestId, "start", undefined, { revision: 1 })), "changed", "another device still showed the old words");
  h.clock.advance(60_000);
  await settle();
  assert.equal(h.ran.length, 0);
  await h.hold(h.id, h.requestId, "start", undefined, { revision: next.revision });
  h.clock.advance(10_000);
  await h.call.done;
  assert.deepEqual(h.ran, [{ ...DRAFT, subject: "Hello again" }]);
});

test("a field that is not offered, an impossible value or a foreign chat changes nothing", async (t) => {
  const h = await standing(t);
  const other = await h.session();
  const edit = (id: string, change: unknown) => h.code(h.sessions.editPermissionInput!(id, h.requestId, change as never));
  assert.equal(await edit(h.id, { input: { attachments: ["/etc/passwd"] } }), "invalid-input");
  assert.equal(await edit(h.id, { input: { api_key: "mine" } }), "invalid-input");
  assert.equal(await edit(h.id, { input: {} }), "invalid-input");
  assert.equal(await edit(h.id, { input: { body: "" } }), "invalid-input");
  assert.equal(await edit(h.id, { input: { body: "x".repeat(300_000) } }), "invalid-input");
  assert.equal(await edit(h.id, { version: 1 }), "invalid-input");
  assert.equal(await edit(h.id, { version: -1 }), "invalid-input");
  assert.equal(await edit(other, { input: { body: "x" } }), "not-found");
  assert.equal(await h.code(h.sessions.revisePermission!(other, h.requestId, "shorter")), "not-found");
  const now = await h.sessions.permissionInput!(h.id, h.requestId);
  assert.deepEqual([now.revision, now.input.body, now.versions?.length], [1, DRAFT.body, 1]);
});

test("every wording stays at hand and can be put back", async (t) => {
  const h = await standing(t);
  await h.sessions.editPermissionInput!(h.id, h.requestId, { input: { body: "Second", subject: "" } });
  const back = await h.sessions.editPermissionInput!(h.id, h.requestId, { version: 0 });
  assert.deepEqual([back.current, back.versions?.length, back.input.body, back.input.subject], [0, 2, DRAFT.body, DRAFT.subject]);
  const again = await h.sessions.editPermissionInput!(h.id, h.requestId, { version: 1 });
  assert.deepEqual([again.input.body, "subject" in again.input], ["Second", false], "what that wording did not have is gone again");
  for (let i = 0; i < OUTGOING_VERSIONS; i += 1) await h.sessions.editPermissionInput!(h.id, h.requestId, { input: { body: `Body ${i}` } });
  const many = await h.sessions.permissionInput!(h.id, h.requestId);
  assert.deepEqual([many.versions?.length, many.current], [OUTGOING_VERSIONS, OUTGOING_VERSIONS - 1]);
});

test("asked to be written differently: nothing goes, and the agent's next call is the same letter", async (t) => {
  // A rule that would allow it does not answer for a person who has just asked for more.
  const h = await standing(t, { verdict: "allow" });
  await h.sessions.editPermissionInput!(h.id, h.requestId, { input: { subject: "Mine" } });
  assert.equal(await h.code(h.sessions.revisePermission!(h.id, h.requestId, "  ")), "invalid-input");
  assert.equal(await h.code(h.sessions.revisePermission!(h.id, h.requestId, "x".repeat(OUTGOING_WORDS_MAX + 1))), "invalid-input");
  await h.sessions.revisePermission!(h.id, h.requestId, " Shorter, please ");
  await h.call.done;
  assert.equal(h.ran.length, 0);
  assert.equal(h.call.answer()?.isError, true);
  assert.match(said(h.call), /Nothing left yet[^]*"Shorter, please"[^]*mail_send/);
  const [answer] = resolved(await h.events(h.id));
  assert.deepEqual([answer?.data.reply, answer?.data.revise], ["reject", "Shorter, please"]);

  const second = h.callAgain({ ...DRAFT, body: "Short." });
  await settle();
  const request = await h.asked(h.id);
  assert.notEqual(request.data.requestId, h.requestId);
  assert.equal(request.data.revises, h.requestId);
  const now = await h.sessions.permissionInput!(h.id, String(request.data.requestId));
  assert.deepEqual(now.versions?.map(({ by, words }) => [by, words]), [["agent", undefined], ["person", undefined], ["agent", "Shorter, please"]]);
  assert.deepEqual([now.current, now.input.body], [2, "Short."]);
  await h.sessions.editPermissionInput!(h.id, String(request.data.requestId), { version: 1 });
  await h.hold(h.id, String(request.data.requestId), "start");
  h.clock.advance(10_000);
  await second.done;
  assert.deepEqual(h.ran, [{ ...DRAFT, subject: "Mine" }]);
});

test("the turn that was to rewrite it ends: a later letter is a new one", async (t) => {
  const h = await standing(t);
  await h.sessions.revisePermission!(h.id, h.requestId, "Shorter");
  await h.call.done;
  h.emit(h.id, { type: "turn/stopped", turnId: "t1", reason: "completed" } as never);
  await settle();
  await h.sessions.send(h.id, { text: "another" });
  await settle();
  h.callAgain();
  await settle();
  const request = await h.asked(h.id);
  assert.equal(request.data.revises, undefined);
  assert.equal((await h.sessions.permissionInput!(h.id, String(request.data.requestId))).versions?.length, 1);
});

test("too late, or its call is gone: nothing is changed and it says why", async (t) => {
  const sent = await standing(t);
  await sent.hold(sent.id, sent.requestId, "start");
  sent.clock.advance(10_000);
  await sent.call.done;
  assert.equal(await sent.code(sent.sessions.editPermissionInput!(sent.id, sent.requestId, { input: { body: "x" } })), "already-released");
  assert.equal(await sent.code(sent.sessions.revisePermission!(sent.id, sent.requestId, "shorter")), "already-released");

  const lost = await standing(t);
  lost.sessions.dispose();
  await settle();
  const next = await setup(t, { dir: lost.dir });
  await settle();
  assert.notEqual(await next.code(next.sessions.editPermissionInput!(lost.id, lost.requestId, { input: { body: "x" } })), "ok");
  assert.equal(lost.ran.length + next.ran.length, 0);
});

test("a chat whose purpose holds what it lets out: a rule may still answer, a person's press waits ten seconds", async (t) => {
  const h = await setup(t, { holds: "agents.run", autoApprove: false });
  const id = await h.session({ purpose: "agents.run" });
  const call = h.call(id);
  await settle();
  const request = await h.asked(id);
  assert.deepEqual([request.data.outgoing, request.data.allowedScopes], [{ undo: "none" }, ["once"]]);
  assert.equal((await h.hold(id, String(request.data.requestId), "start"))?.state, "held");
  assert.equal(h.ran.length, 0);
  h.clock.advance(10_000);
  await call.done;
  assert.equal(h.ran.length, 1);

  h.setVerdict("allow");
  await h.call(id).done;
  assert.equal(h.ran.length, 2, "what the person allowed for good does not stop at a card");

  h.setVerdict("ask");
  const letter = h.call(id);
  await settle();
  const first = String((await h.asked(id)).data.requestId);
  await h.sessions.revisePermission!(id, first, "Shorter");
  await letter.done;
  h.setVerdict("allow");
  h.call(id);
  await settle();
  assert.equal((await h.asked(id)).data.revises, first, "but the wording they asked for is theirs to see first");
  assert.equal(h.ran.length, 2);

  const plain = await h.session({ purpose: "other.run" });
  h.setVerdict("ask");
  h.call(plain);
  await settle();
  assert.equal((await h.asked(plain)).data.outgoing, undefined);
});

test("an account that may not approve may not change what would be approved, but may send it back", async () => {
  const did: string[] = [];
  const base = {
    editPermissionInput: async () => { did.push("edit"); }, revisePermission: async () => { did.push("revise"); },
    replyPermission: async () => {}, create: async () => {}, send: async () => {},
  };
  const guarded = guardedSessionService(base as never, { approvals: "none", models: [] } as never);
  await assert.rejects(guarded.editPermissionInput!("s", "r", { input: {} }), { code: "forbidden" });
  await guarded.revisePermission!("s", "r", "shorter");
  assert.deepEqual(did, ["revise"]);
});
