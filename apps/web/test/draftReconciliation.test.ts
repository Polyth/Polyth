import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acknowledgeDraftRevision, adoptServerDraft, loadScopedDraftRecord,
  draftWireKey, recordLocalAttachmentEdit, recordLocalDraftEdit, trackOutboundDraftWrite,
} from "../src/draftRecord.ts";
import { setClientReliabilityContext, setClientReliabilityProject, clientPersistenceScope } from "../src/reliabilityContext.ts";
import { setActiveBrowserAccount } from "../src/accountStorage.ts";

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

function withDraftStorage(run: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() });
  try {
    setClientReliabilityContext({ connectionScope: "draft-reconciliation", spaceId: "default" });
    setClientReliabilityProject("p");
    setActiveBrowserAccount("usr_draft-reconciliation");
    run();
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}

test("an in-flight own projection does not conflict with a newer local edit", () => withDraftStorage(() => {
  adoptServerDraft("s", "", 4);
  const sent = recordLocalDraftEdit("s", "first");
  const settle = trackOutboundDraftWrite("s", draftWireKey("first", []), clientPersistenceScope({ sessionId: "s" }));
  recordLocalDraftEdit("s", "first and more");

  const echoed = adoptServerDraft("s", "first", 5);
  assert.equal(echoed.text, "first and more");
  assert.equal(echoed.dirty, true);
  assert.equal(echoed.serverUpdatedAt, 5);
  assert.equal(echoed.conflict, undefined);

  settle(true);
  acknowledgeDraftRevision("s", sent.revision, 5);
  assert.equal(loadScopedDraftRecord("s").dirty, true);
  const remote = adoptServerDraft("s", "other client", 6);
  assert.equal(remote.text, "first and more");
  assert.deepEqual(remote.conflict, { text: "other client", serverUpdatedAt: 6 });
}));

test("an uncertain own write remains recognizable when its projection arrives late", () => withDraftStorage(() => {
  adoptServerDraft("s", "", 10);
  recordLocalDraftEdit("s", "sent before disconnect");
  const settle = trackOutboundDraftWrite("s", draftWireKey("sent before disconnect", []), clientPersistenceScope({ sessionId: "s" }));
  recordLocalDraftEdit("s", "continued locally");
  settle(false);

  const echoed = adoptServerDraft("s", "sent before disconnect", 11);
  assert.equal(echoed.text, "continued locally");
  assert.equal(echoed.conflict, undefined);
  assert.equal(echoed.serverUpdatedAt, 11);
}));

const pill = (id: string) => ({ id, name: `${id}.png`, mime: "image/png", size: 1 });

test("adopting a server draft brings its pills with its text", () => withDraftStorage(() => {
  adoptServerDraft("pill1", "", 4);
  const adopted = adoptServerDraft("pill1", "see this", 5, [pill("a")]);
  assert.equal(adopted.text, "see this");
  assert.deepEqual(adopted.attachments.map((ref) => ref.id), ["a"]);
  // A later server draft without pills removes them from a clean record.
  const cleared = adoptServerDraft("pill1", "see this", 6);
  assert.deepEqual(cleared.attachments, []);
}));

test("a pill edit marks the record dirty; the same pills do not", () => withDraftStorage(() => {
  adoptServerDraft("pill2", "t", 4);
  assert.equal(recordLocalAttachmentEdit("pill2", [pill("a")]).dirty, true);
  const settled = adoptServerDraft("pill2", "t", 5, [pill("a")]);
  assert.equal(settled.dirty, false);
  assert.ok(!recordLocalAttachmentEdit("pill2", [pill("a")]).dirty, "same ids is not an edit");
}));

test("the echo of a dirty local pill edit acknowledges the write", () => withDraftStorage(() => {
  adoptServerDraft("pill3", "t", 4);
  recordLocalAttachmentEdit("pill3", [pill("a")]);
  const settle = trackOutboundDraftWrite("pill3", draftWireKey("t", [pill("a")]), clientPersistenceScope({ sessionId: "pill3" }));
  settle(true);
  const echoed = adoptServerDraft("pill3", "t", 5, [pill("a")]);
  assert.equal(echoed.dirty, false);
  assert.equal(echoed.conflict, undefined);
  assert.equal(echoed.serverUpdatedAt, 5);
}));

test("pills added before the server kept any are a local edit to push, not a conflict", () => withDraftStorage(() => {
  adoptServerDraft("pill4", "t", 4);
  // Pills restored locally from an older client, same stamp and text.
  const local = recordLocalAttachmentEdit("pill4", [pill("a")]);
  assert.equal(local.dirty, true);
  const again = adoptServerDraft("pill4", "t", 4);
  assert.equal(again.dirty, true);
  assert.equal(again.conflict, undefined);
  assert.deepEqual(again.attachments.map((ref) => ref.id), ["a"]);
}));

test("a different server pill set under a dirty record is kept as a conflict", () => withDraftStorage(() => {
  adoptServerDraft("pill5", "t", 4);
  recordLocalDraftEdit("pill5", "t and more");
  const result = adoptServerDraft("pill5", "t", 6, [pill("z")]);
  assert.equal(result.text, "t and more");
  assert.ok(result.conflict);
}));
