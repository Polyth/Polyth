// A launch lands where the last one left off: the project and the chat its
// navigation record names. The boot activates a project first, and activating
// one writes that record anew without a chat, so it is read before that.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project, SessionProjection } from "@polyth/contracts";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://127.0.0.1:41874/" });
Object.assign(globalThis, { window: dom as unknown as typeof globalThis & Window, document: dom.document as unknown as Document });
for (const name of ["navigator", "localStorage", "sessionStorage", "location", "history", "HTMLElement", "Element", "Node", "Event", "CustomEvent"] as const) {
  Object.defineProperty(globalThis, name, { value: (dom as unknown as Record<string, unknown>)[name], configurable: true, writable: true });
}
class NoSocket { close() {} addEventListener() {} removeEventListener() {} send() {} }
Object.assign(globalThis, { WebSocket: NoSocket });

const projects: Project[] = ["p1", "p2"].map((id) => ({ id, path: `/work/${id}`, name: id, createdAt: 1 }));
const chat = (id: string, projectId: string): SessionProjection =>
  ({ id, projectId, title: id, status: "idle", createdAt: 1, updatedAt: 1, summary: true } as SessionProjection);

const asked: string[] = [];
(globalThis as { fetch?: unknown }).fetch = async (input: string | URL | Request) => {
  const { pathname } = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, "http://127.0.0.1:41874");
  asked.push(pathname);
  const opened = /^\/api\/sessions\/(c\d)(\/events)?$/.exec(pathname);
  if (opened?.[2]) return Response.json([{ id: `e-${opened[1]}`, sessionId: opened[1], seq: 1, time: 1, type: "user/message", data: { text: "Hi" }, v: 1 }]);
  if (opened) return Response.json({ ...chat(opened[1]!, "p2"), summary: undefined });
  // The boot list, and everything else a launch asks, is still on its way.
  return new Promise<Response>(() => undefined);
};

/** The app's own store on the phone, each read a request of its own. */
const records = new Map<string, string>();
const kindOf = (key: string) => key.split(".")[1]!;
const recordOf = (kind: string) => [...records].find(([key]) => kindOf(key) === kind)?.[1] ?? null;
const readsAsked: string[] = [];
const { setClientPersistenceBackend, writeClientRecord, flushClientPersistence } = await import("../src/clientPersistence.ts");
const backend = {
  async get(key: string) { readsAsked.push(kindOf(key)); await new Promise((resolve) => setTimeout(resolve, 5)); return records.get(key) ?? null; },
  async set(key: string, value: string) { records.set(key, value); },
  async remove(key: string) { records.delete(key); },
};
setClientPersistenceBackend(backend);

const store = await import("../src/store.ts");
const { firstScreenRestored, init, readLaunchRecords } = await import("../src/init.ts");
const { clientAccountPersistenceScope, clientPersistenceScope } = await import("../src/reliabilityContext.ts");
const { encodeNavigatorSnapshot, writeNavigatorSnapshot } = await import("../src/navigatorSnapshot.ts");
const { updateScopedDraftRecord } = await import("../src/draftRecord.ts");

after(() => { setTimeout(() => process.exit(), 0); });

test("a launch opens the chat the last one left open, from the records alone", async () => {
  // The last launch: chat c2 of project p2, with a draft in it, and a draft of
  // a new chat nobody sent.
  writeNavigatorSnapshot(clientAccountPersistenceScope(), encodeNavigatorSnapshot({
    savedAt: 1, spaceId: "default", projects, projectId: "p2", sessions: [chat("c1", "p2"), chat("c2", "p2")], branch: null,
  })!);
  writeClientRecord("restored-navigation", clientAccountPersistenceScope(),
    JSON.stringify({ v: 1, spaceId: "default", projectId: "p2", sessionId: "c2" }));
  updateScopedDraftRecord("c2", { text: "Half a thought" }, clientPersistenceScope({ projectId: "p2", sessionId: "c2" }));
  updateScopedDraftRecord(null, { text: "Another chat, some day" }, clientPersistenceScope({ projectId: "p2" }));
  localStorage.setItem("polyth.activeProjectId", "p2");
  await flushClientPersistence();
  // A new page: nothing is in memory.
  setClientPersistenceBackend(backend);
  readsAsked.length = 0;

  await readLaunchRecords();
  const readAhead = readsAsked.length;
  void init();
  await firstScreenRestored();

  assert.equal(store.getState().activeProjectId, "p2");
  assert.equal(store.getState().activeSessionId, "c2", "the chat, not the unsent new one");
  assert.equal(store.getState().newSessionIntent, null);
  assert.equal(store.getState().events.c2?.length, 1);
  await flushClientPersistence();
  assert.equal(JSON.parse(recordOf("restored-navigation")!).sessionId, "c2", "and the next launch will find it too");
  assert.deepEqual(readsAsked.slice(readAhead).filter((kind) => kind !== "unsent-intent"), [],
    "the first screen waits for no record once the boot's own reads are out");
});
