// A chat started from a message: the `session/seed` row, and the unsent chat
// that opens with that message, an empty composer and the old draft shelved.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import type { JsonObject, SessionEvent } from "@polyth/contracts";
import { buildModel } from "../src/reduce.ts";
import { firstUserText, promptIndex } from "../src/utils.ts";
import { setActiveBrowserAccount } from "../src/accountStorage.ts";
import { setClientPersistenceBackend } from "../src/clientPersistence.ts";
import { loadScopedDraftRecord } from "../src/draftRecord.ts";
import { setClientReliabilityContext, setClientReliabilityProject } from "../src/reliabilityContext.ts";
import { activateSession, getState, hasPreviousNewSessionDraft, saveNewSessionDraftText, startNewSession } from "../src/store.ts";
import { startSessionFromMessage } from "../src/components/chatActionHandoffs.ts";

function ev(seq: number, type: string, data: JsonObject): SessionEvent {
  return { id: `e${seq}`, sessionId: "s1", seq, time: 1_700_000_000_000 + seq, type, data, v: 1 };
}

test("session/seed reduces to one seed row; malformed or repeated seeds add nothing", () => {
  const model = buildModel([
    ev(1, "session/seed", { role: "assistant", text: "Use a queue.", carriedBy: { userId: "u1" } }),
    ev(2, "session/seed", { role: "user", text: "a second seed" }),
    ev(3, "user/message", { text: "full prompt with the quote", displayText: "why a queue?" }),
  ]);
  const kinds = model.messages.map((message) => message.kind);
  assert.deepEqual(kinds, ["seed", "user"]);
  const seed = model.messages[0]!;
  assert.ok(seed.kind === "seed");
  assert.equal(seed.role, "assistant");
  assert.equal(seed.text, "Use a queue.");
  const prompt = model.messages[1]!;
  assert.ok(prompt.kind === "user");
  assert.equal(prompt.text, "why a queue?", "the bubble shows the person's words only");

  for (const data of [{}, { role: "system", text: "x" }, { role: "user", text: "  " }, { role: "user", text: 4 }]) {
    assert.deepEqual(buildModel([ev(1, "session/seed", data as JsonObject)]).messages, [], JSON.stringify(data));
  }
});

test("a seed is never the chat's first prompt nor a prompt-history entry", () => {
  const events = [ev(1, "session/seed", { role: "user", text: "the earlier prompt" })];
  assert.equal(firstUserText(events), undefined);
  assert.deepEqual(promptIndex(buildModel(events).messages), []);
});

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

test("starting from a message opens an empty seeded chat, shelves the unsent draft, and a plain New chat drops the seed", () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() });
  try {
    setClientPersistenceBackend(null);
    setClientReliabilityContext({ connectionScope: "seed-start", spaceId: "default" });
    setClientReliabilityProject("p");
    setActiveBrowserAccount("usr_seed");
    startNewSession("p", { draft: "" });
    saveNewSessionDraftText("p", "half-written idea");
    activateSession("existing");

    assert.equal(startSessionFromMessage(null, { role: "assistant", text: "x" }), false);
    assert.equal(startSessionFromMessage("p", { role: "assistant", text: "   " }), false);
    assert.equal(startSessionFromMessage("p", { role: "assistant", text: "Use a queue." }), true);
    const state = getState();
    assert.equal(state.activeSessionId, null);
    assert.equal(state.newSessionIntent?.draft, "");
    assert.deepEqual(state.newSessionIntent?.seedMessage, { role: "assistant", text: "Use a queue." });
    assert.equal(loadScopedDraftRecord(null).text, "");
    assert.equal(hasPreviousNewSessionDraft("p"), true, "the half-written draft waits on the shelf");
    assert.equal(loadScopedDraftRecord(null).previousNewSessionDrafts?.at(-1)?.text, "half-written idea");

    activateSession("existing");
    startNewSession("p");
    assert.equal(getState().newSessionIntent?.seedMessage, undefined, "an ordinary New chat starts from nothing");
  } finally {
    setClientPersistenceBackend(null);
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("the first send carries the seed with the start request and the echo", async () => {
  const source = await readFile(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");
  assert.match(source, /target === null && intentAtSend\?\.projectId === activeProjectId\s*\? intentAtSend\.seedMessage : undefined/);
  assert.match(source, /\.\.\.\(seedMessage \? \{ seedMessage \} : \{\}\)/);
  assert.match(source, /\.\.\.\(seedMessage \? \{ seed: seedMessage \} : \{\}\)/);
});
