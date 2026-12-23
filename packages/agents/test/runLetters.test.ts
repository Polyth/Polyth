// What a run's record keeps of the letters it asked to let out: one line per
// letter through every rewriting, and never what the letter says.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, PermissionInputDto, SessionEvent } from "@polyth/contracts";
import { createRunLetters, letterFacts, type AgentRunLetter } from "../src/runLetters.ts";

const MAIL = "google_gmail_send";
const settle = () => new Promise((resolve) => setTimeout(resolve, 2));

function watch(known?: readonly AgentRunLetter[]) {
  const inputs = new Map<string, Pick<PermissionInputDto, "input" | "about">>();
  const saved: AgentRunLetter[][] = [];
  const letters = createRunLetters({ ...(known ? { known } : {}), read: async (id) => inputs.get(id), changed: (list) => { saved.push(list); } });
  let time = 100;
  const say = (type: string, data: JsonObject = {}) => { letters.note({ type, time: (time += 1), data } as unknown as SessionEvent); };
  return { inputs, say, now: () => saved.at(-1) ?? [], saved, ask: (requestId: string, more: JsonObject = {}) => { say("permission/requested", { requestId, tool: MAIL, outgoing: { undo: "none" }, ...more }); } };
}

test("a letter that was sent keeps whom and what about, and when", async () => {
  const run = watch();
  run.inputs.set("r1", { input: { to: ["ada@example.com"], subject: "Offer", body: "The secret words" } });
  run.ask("r1");
  await settle();
  assert.deepEqual(run.now(), [{ id: "r1", request: "r1", tool: MAIL, to: ["ada@example.com"], others: undefined, subject: "Offer", state: "asked", at: 101 }]);
  run.say("permission/resolved", { requestId: "r1", reply: "once" });
  assert.equal(run.now()[0]!.state, "leaving");
  run.say("tool/result", { tool: "read_file" });
  assert.equal(run.now()[0]!.state, "leaving", "another call's end is not its own");
  run.say("tool/result", { tool: `mcp__polyth__${MAIL}` });
  assert.deepEqual([run.now()[0]!.state, run.now()[0]!.done], ["sent", 104]);
  assert.doesNotMatch(JSON.stringify(run.saved), /secret words/);
});

test("a rewritten letter stays the same letter in its place", async () => {
  const run = watch();
  run.inputs.set("r1", { input: { to: ["ada@example.com"], subject: "Offer" } });
  run.inputs.set("r2", { input: { to: ["ada@example.com", "bob@example.com"], subject: "Offer, shorter" } });
  run.ask("r1");
  await settle();
  run.say("permission/resolved", { requestId: "r1", reply: "reject", revise: "Shorter" });
  run.say("tool/error", { tool: MAIL });
  assert.equal(run.now()[0]!.state, "rewriting");
  run.ask("r2", { revises: "r1" });
  assert.deepEqual([run.now().length, run.now()[0]!.id, run.now()[0]!.request, run.now()[0]!.subject], [1, "r1", "r2", "Offer"], "the old facts stand until the new ones are read");
  await settle();
  assert.deepEqual([run.now()[0]!.subject, run.now()[0]!.to.length, run.now()[0]!.at], ["Offer, shorter", 2, 101]);
  run.say("permission/resolved", { requestId: "r2", reply: "reject" });
  assert.equal(run.now()[0]!.state, "dropped");
});

test("a person's own edit is read again; an agent that ends without rewriting drops the letter", async () => {
  const run = watch();
  run.inputs.set("r1", { input: { to: ["ada@example.com"], subject: "Offer" } });
  run.ask("r1");
  await settle();
  run.inputs.set("r1", { input: { to: ["ada@example.com"], subject: "My offer" } });
  run.say("permission/edited", { requestId: "r1" });
  await settle();
  assert.equal(run.now()[0]!.subject, "My offer");
  run.say("permission/held", { requestId: "r1", until: 9 });
  assert.equal(run.now()[0]!.state, "leaving", "for its ten seconds nobody is waited for");
  run.say("permission/hold-cancelled", { requestId: "r1" });
  assert.deepEqual([run.now()[0]!.state, run.now()[0]!.done], ["asked", undefined]);
  run.say("permission/resolved", { requestId: "r1", reply: "reject", revise: "Warmer" });
  run.say("turn/stopped");
  assert.equal(run.now()[0]!.state, "dropped");
});

test("a failed sending, an expired request, a subagent's letter and an ordinary permission", () => {
  const run = watch();
  run.say("permission/requested", { requestId: "p", tool: "bash" });
  run.ask("child", { sourceSessionId: "s2" });
  assert.deepEqual(run.now(), []);
  run.ask("r1");
  run.say("permission/resolved", { requestId: "r1", reply: "once" });
  run.say("tool/error", { tool: MAIL });
  assert.equal(run.now()[0]!.state, "failed");
  run.ask("r2");
  run.say("permission/expired", { requestId: "r2" });
  assert.deepEqual(run.now().map(({ state }) => state), ["failed", "dropped"]);
});

test("an observer that starts over keeps what the first one had read", () => {
  const run = watch([{ id: "r1", request: "r1", tool: MAIL, to: ["ada@example.com"], subject: "Offer", state: "leaving", at: 1 }]);
  run.ask("r1");
  assert.deepEqual([run.now()[0]!.subject, run.now()[0]!.to], ["Offer", ["ada@example.com"]]);
});

test("an invitation is named by its event, and a long list of people is counted", () => {
  assert.deepEqual(letterFacts({ input: { event: { summary: " Lunch\n", attendees: [{ email: "ada@example.com" }] } } }), { to: ["ada@example.com"], subject: "Lunch" });
  assert.deepEqual(letterFacts({ input: { eventId: "e", patch: {} }, about: { event: { title: "Sync", guests: ["a@example.com"] } } as never }), { to: ["a@example.com"], subject: "Sync" });
  const many = letterFacts({ input: { to: Array.from({ length: 8 }, (_, i) => `p${i}@example.com`), subject: "All" } });
  assert.deepEqual([many.to.length, many.others], [5, 3]);
});
