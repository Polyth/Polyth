import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionEvent, SessionProjection } from "@polyth/contracts";
import { COACH_MATTER_PURPOSE } from "../src/template.ts";
import { createCoachStatus } from "../widgets/coachStatus.ts";

function host() {
  const chats = new Map<string, Partial<SessionProjection>>();
  let changed = () => {};
  let told: (event: SessionEvent) => void = () => {};
  const stopped: string[] = [];
  return {
    chats, stopped,
    set(id: string, chat: Partial<SessionProjection>) { chats.set(id, { projectId: "life", purpose: COACH_MATTER_PURPOSE, status: "idle", ...chat }); changed(); },
    tell(sessionId: string) { told({ sessionId } as SessionEvent); },
    sessions: {
      get: (id: string) => chats.get(id) as SessionProjection | undefined,
      subscribe: (listener: () => void) => { changed = listener; return () => { stopped.push("store"); }; },
      subscribeEvents: (listener: (event: SessionEvent) => void) => { told = listener; return () => { stopped.push("events"); }; },
    },
  };
}

test("a matter counts for its project by what its chat does now, and an idle or archived one does not", () => {
  const h = host();
  h.set("a", { status: "working" });
  h.set("b", { status: "waiting" });
  h.set("c", { status: "working", attention: { permissions: 1, questions: 0 } as never });
  h.set("d", { status: "failed", projectId: "other" });
  h.set("e", {});
  h.set("f", { status: "archived", attention: { permissions: 1 } as never });
  const status = createCoachStatus(h.sessions);
  let calls = 0;
  const stop = status.source.subscribe(() => { calls += 1; });
  status.learn(["a", "b", "c", "d", "e", "f"]);
  assert.deepEqual(Object.fromEntries(status.source.read()), { life: { working: 1, questions: 1, permissions: 1 }, other: { failed: 1 } });
  assert.equal(calls, 1);
  const before = status.source.read();
  h.set("e", { title: "New name" });
  assert.equal(calls, 1, "a change that says nothing new wakes nobody");
  assert.equal(status.source.read(), before);
  h.set("a", {});
  assert.equal(calls, 2);
  assert.deepEqual(status.source.read().get("life"), { questions: 1, permissions: 1 });
  stop();
  h.set("b", {});
  assert.equal(calls, 2);
  status.dispose();
  assert.deepEqual(h.stopped.toSorted(), ["events", "store"]);
});

test("a matter nobody listed yet is known by its own event, and an ordinary chat never is", () => {
  const h = host();
  const status = createCoachStatus(h.sessions);
  h.set("new", { status: "working" });
  h.set("chat", { status: "working", purpose: undefined });
  h.tell("chat");
  assert.equal(status.source.read().size, 0);
  h.tell("new");
  assert.deepEqual(status.source.read().get("life"), { working: 1 });
  status.dispose();
});
