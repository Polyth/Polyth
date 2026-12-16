// The container definition the session lists draw: one container per folder in
// tree order, a chat's folder read from its projection, and a drop filed through
// the organize route.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { SessionFolderDto, SessionProjection } from "@polyth/contracts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

interface Call { url: string; method: string; body: unknown }
const calls: Call[] = [];

// The client captures `globalThis.fetch` when it loads, so the stub goes first.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  calls.push({
    url: String(input),
    method: init?.method ?? "GET",
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  });
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({ ok: true }),
    text: async () => "{\"ok\":true}",
  } as Response;
}) as typeof fetch;

const { acceptFolders, resetFolders } = await import("../widgets/client.ts");
const { containerOf, containersOf, folderContainers, folderTreeOrder } = await import("../widgets/containers.ts");

const folder = (
  id: string,
  name: string,
  position: number,
  parentId?: string,
): SessionFolderDto => ({
  id, projectId: "p", name, position, revision: 1,
  ...(parentId ? { parentId } : {}),
});

const session = (id: string, projectId: string, folderId?: string): SessionProjection => ({
  id, projectId, title: id, status: "idle", createdAt: 1, updatedAt: 1, lastTurnAt: 1,
  ...(folderId ? { folderId } : {}),
} as unknown as SessionProjection);

test("folders are drawn parents before children and siblings by position", () => {
  resetFolders();
  // Deliberately out of order, and a child whose sibling comes later.
  acceptFolders("p", [
    folder("work", "Work", 2),
    folder("inbox", "Inbox", 1),
    folder("drafts", "Drafts", 2, "inbox"),
    folder("clients", "Clients", 1, "inbox"),
  ]);
  const containers = containersOf("p");
  assert.deepEqual(containers.map((container) => container.key), ["inbox", "clients", "drafts", "work"]);
  assert.deepEqual(containers.map((container) => container.label), ["Inbox", "Clients", "Drafts", "Work"]);
  assert.deepEqual(containers.map((container) => container.parentKey), [undefined, "inbox", "inbox", undefined]);
});

test("a folder whose parent is unknown goes to the top", () => {
  resetFolders();
  acceptFolders("p", [
    folder("orphan", "Orphan", 2, "deleted-parent"),
    folder("top", "Top", 1),
  ]);
  assert.deepEqual(containersOf("p").map((container) => container.key), ["top", "orphan"]);
  assert.equal(containersOf("p")[1]!.parentKey, "deleted-parent");
});

test("a chat's folder comes from its projection, and a lost folder leaves it loose", () => {
  resetFolders();
  acceptFolders("p", [folder("inbox", "Inbox", 1)]);
  acceptFolders("other", []);
  assert.equal(containerOf(session("s1", "p", "inbox")), "inbox");
  assert.equal(containerOf(session("s2", "p")), undefined);
  // Filed in a folder this project does not have (or another project's): loose.
  assert.equal(containerOf(session("s3", "p", "gone")), undefined);
  assert.equal(containerOf(session("s4", "other", "inbox")), undefined);
});

test("a folder tree that somehow loops still draws every folder once", () => {
  const loop = [
    { ...folder("a", "A", 1, "b") },
    { ...folder("b", "B", 1, "a") },
  ];
  assert.deepEqual(folderTreeOrder(loop).map((entry) => entry.id).sort(), ["a", "b"]);
});

/** The host's session rows, as `host.sessions` hands them over. */
function hostRows(...sessions: SessionProjection[]) {
  const byId = new Map(sessions.map((row) => [row.id, row]));
  return {
    byId,
    get: (id: string) => byId.get(id),
    upsert: (row: SessionProjection) => { byId.set(row.id, row); },
  };
}

test("dropping chats on a folder files them through the organize route and in the host's rows", async () => {
  resetFolders();
  acceptFolders("p", [folder("inbox", "Inbox", 1)]);
  calls.length = 0;
  const rows = hostRows(session("s1", "p"), session("s2", "p"));
  folderContainers(rows).drop!("p", "inbox", ["s1", "s2"]);
  for (let tick = 0; tick < 20 && rows.byId.get("s2")?.folderId !== "inbox"; tick += 1) {
    await new Promise((done) => setTimeout(done, 1));
  }
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [
    "PATCH /api/sessions/s1/organize",
    "PATCH /api/sessions/s2/organize",
  ]);
  assert.deepEqual(calls.map((call) => call.body), [{ folderId: "inbox" }, { folderId: "inbox" }]);
  // Drawn in the folder without waiting for the server's echo over the socket.
  assert.equal(containerOf(rows.byId.get("s1")!), "inbox");
  assert.equal(containerOf(rows.byId.get("s2")!), "inbox");
});

test("a project with no folders draws no containers", () => {
  resetFolders();
  acceptFolders("empty", []);
  assert.deepEqual(containersOf("empty"), []);
  assert.equal(folderContainers(hostRows()).id, "session-folders.folders");
});
