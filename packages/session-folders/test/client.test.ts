// The package's own catalogue completeness and the folder cache's contract:
// a project is read once, an in-flight read is shared, and a failed one is kept
// where the UI can show it.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { SessionFolderDto, SessionProjection } from "@polyth/contracts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { en } = await import("../src/i18n/en.ts");
const { sessionFoldersLocales } = await import("../src/i18n/index.ts");

test("every locale carries exactly the English keys", () => {
  const expected = Object.keys(en).sort();
  for (const [locale, messages] of Object.entries(sessionFoldersLocales)) {
    assert.deepEqual(Object.keys(messages).sort(), expected, `${locale} keys`);
    for (const key of expected) {
      assert.ok((messages as Record<string, string>)[key]?.trim(), `${locale} ${key} is empty`);
    }
  }
});

interface Call { url: string; method: string }
const calls: Call[] = [];
let folders: SessionFolderDto[] = [];
const conflict = { error: "conflict", message: "A folder named “Work” already exists here." };
const response = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  statusText: status === 409 ? "Conflict" : "OK",
  json: async () => body,
  text: async () => JSON.stringify(body),
} as Response);

// The client captures `globalThis.fetch` when it loads, so one stub routes
// every project by its query instead of swapping per test.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  calls.push({ url, method: init?.method ?? "GET" });
  return url.includes("projectId=broken") || url.includes("/sessions/refused/")
    ? response(409, conflict)
    : response(200, folders);
}) as typeof fetch;

const client = await import("../widgets/client.ts");

const folder = (id: string, name: string, position: number): SessionFolderDto => ({
  id, projectId: "p", name, position, revision: 1,
});

test("a project is loaded lazily, once, and a parallel ask shares the read", async () => {
  client.resetFolders();
  calls.length = 0;
  folders = [folder("a", "A", 1)];
  assert.deepEqual(client.getFolders("lazy"), []);
  await Promise.all([client.loadFolders("lazy"), client.loadFolders("lazy")]);
  assert.equal(calls.filter((call) => call.url.startsWith("/api/folders?projectId=lazy")).length, 1);
  assert.deepEqual(client.getFolders("lazy").map((entry) => entry.name), ["A"]);
  // A loaded project is not asked for again on every render.
  client.getFolders("lazy");
  assert.equal(calls.length, 1);
});

test("a refused load is kept in the project's state", async () => {
  client.resetFolders();
  await client.loadFolders("broken");
  const error = client.getFolderError("broken");
  assert.equal((error as Error).message, conflict.message);
  assert.deepEqual(client.getFolders("broken"), []);
});

test("a moved chat is filed in the host's rows as soon as its write lands", async () => {
  // A phone's socket can sit silent after the app was in the background: the
  // server's echo never came and the chat stayed where it was in the list.
  const row = (id: string, folderId?: string): SessionProjection => ({
    id, projectId: "p", title: id, status: "idle", createdAt: 1, updatedAt: 1,
    ...(folderId ? { folderId } : {}),
  });
  const byId = new Map([["s1", row("s1")], ["s2", row("s2", "old")], ["refused", row("refused")]]);
  const rows = { get: (id: string) => byId.get(id), upsert: (next: SessionProjection) => { byId.set(next.id, next); } };

  const outcome = await client.moveSessions(rows, ["s1", "s2", "refused", "unlisted"], "inbox");
  assert.deepEqual(outcome.succeeded, ["s1", "s2", "unlisted"]);
  assert.deepEqual(outcome.failed, [{ id: "refused", code: "conflict" }]);
  assert.equal(byId.get("s1")!.folderId, "inbox");
  assert.equal(byId.get("s2")!.folderId, "inbox");
  assert.equal(byId.get("refused")!.folderId, undefined, "a refused move leaves its row alone");
  assert.equal(byId.has("unlisted"), false, "a chat this browser lists nowhere is not made up");

  await client.moveSessions(rows, ["s1"], null);
  assert.equal("folderId" in byId.get("s1")!, false, "No folder clears the row's folder");
});
