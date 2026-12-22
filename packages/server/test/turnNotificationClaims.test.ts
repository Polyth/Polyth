import assert from "node:assert/strict";
import test from "node:test";
import { createTurnNotificationClaims, type AttentionRequest } from "../src/turnNotificationClaims.ts";

const question = (sessionId: string, requestId = "q1"): AttentionRequest => ({ sessionId, kind: "question", requestId });

function rig() {
  const told: string[] = [];
  const answered = new Set<string>();
  let stopping = false;
  const claims = createTurnNotificationClaims<AttentionRequest>({
    open: async ({ sessionId }) => { if (sessionId === "broken") throw new Error("no"); return !answered.has(sessionId); },
    announce: ({ sessionId, kind, requestId }) => { told.push(`${sessionId}:${kind}:${requestId}`); },
    stopping: () => stopping,
  });
  /** What the host does with a request. */
  const ask = (request: AttentionRequest): void => { if (!claims.attention(request)) told.push(`host:${request.sessionId}`); };
  return { claims, told, answered, ask, stop: () => { stopping = true; }, settle: () => new Promise((done) => { setImmediate(done); }) };
}

function quietly<T>(work: () => T): { result: T; errors: number } {
  const error = console.error;
  let errors = 0;
  console.error = () => { errors += 1; };
  try { const result = work(); return { result, errors }; } finally { console.error = error; }
}

test("a claim of turns alone leaves questions and permissions to the host", async () => {
  const { claims, told, ask, settle } = rig();
  const claim = claims.claim((id) => id === "mine");
  assert.deepEqual([claims.turn("mine"), claims.turn("other")], [true, false]);
  ask(question("mine"));
  ask({ sessionId: "mine", kind: "permission" });
  assert.deepEqual(told, ["host:mine", "host:mine"]);
  await claim.dispose();
  await settle();
  assert.deepEqual([claims.turn("mine"), told.length], [false, 2]);
});

test("a claimed question is the package's; what it does not take stays the host's", () => {
  const { claims, told, ask } = rig();
  const seen: AttentionRequest[] = [];
  claims.claim(() => false, { attention: (request) => { seen.push(request); return request.sessionId === "mine" ? "held" : request.sessionId === "off" ? "done" : false; } });
  for (const id of ["mine", "off", "other"]) ask(question(id));
  assert.deepEqual([told, seen[0]], [["host:other"], { sessionId: "mine", kind: "question", requestId: "q1" }]);
});

test("a handler that throws loses nothing: the host tells, now and not again", async () => {
  const { claims, told, ask, settle } = rig();
  const claim = claims.claim(() => { throw new Error("broken"); }, { attention: () => { throw new Error("broken"); } });
  assert.equal(quietly(() => { ask(question("mine")); return claims.turn("mine"); }).errors, 2);
  await claim.dispose();
  await settle();
  assert.deepEqual(told, ["host:mine"]);
});

test("the package goes away: the host tells what is held and still asked, the newest of a chat once", async () => {
  const { claims, told, answered, ask, settle } = rig();
  const claim = claims.claim(() => true, { attention: ({ sessionId }) => (sessionId === "off" ? "done" : "held") });
  for (const id of ["night", "told", "answered", "off", "broken"]) ask(question(id));
  ask(question("night", "q2"));
  claim.told!("told");
  answered.add("answered");
  await claim.dispose();
  await claim.dispose();
  await settle();
  assert.deepEqual(told.sort(), ["broken:question:q1", "night:question:q2"]);
  ask(question("later"));
  assert.equal(told.at(-1), "host:later");
});

test("told while it is being asked is told; a server that stops sounds nothing", async () => {
  const { claims, told, ask, stop, settle } = rig();
  const claim: ReturnType<typeof claims.claim> = claims.claim(() => true, { attention: ({ sessionId }) => { if (sessionId === "now") claim.told!("now"); return "held"; } });
  ask(question("now"));
  ask(question("night"));
  stop();
  await claim.dispose();
  await settle();
  assert.deepEqual(told, []);
});
