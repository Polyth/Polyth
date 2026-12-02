// Composer attachment pills and timeline reducer rendering.
// DOM-free (localStorage shimmed).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AttachmentRef, JsonObject, SessionEvent } from "@polyth/contracts";

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};

const {
  addAttachment, attachBrowserContext, attachNativeStagedUpload, attachText, clearAttachments, setChatFolderProjects, detachAttachment, insertAttachment, isLargeTextPaste, MAX_PENDING_ATTACHMENTS, newAttachmentId, pendingAttachments,
  removeAttachment, seedAttachments, takeAttachments, uploadInboxFile,
} = await import("../src/attachments.ts");
const { UPLOAD_PART_BYTES } = await import("@polyth/session/web-api");
const { buildModel } = await import("../src/reduce.ts");
const { nativeStagedAttachments, removeNativeStagedAttachment } = await import("../src/draftRecord.ts");
const { setClientReliabilityContext, setClientReliabilityProject } = await import("../src/reliabilityContext.ts");
const { setActiveBrowserAccount } = await import("../src/accountStorage.ts");

const ref = (over: Partial<AttachmentRef> = {}): AttachmentRef => ({
  id: crypto.randomUUID(), name: "a.txt", mime: "text/plain", size: 4, kind: "file", path: "a.txt", ...over,
});

test("equal file paths in separate repositories remain separate attachments", () => {
  const session = "repository-dedup";
  clearAttachments(session);
  addAttachment(session, ref({ path: "src/index.ts", repositoryId: "web" }));
  addAttachment(session, ref({ path: "src/index.ts", repositoryId: "api" }));
  addAttachment(session, ref({ path: "src/index.ts", repositoryId: "api" }));
  assert.equal(pendingAttachments(session).length, 2);
  clearAttachments(session);
});

test("isLargeTextPaste uses char or line thresholds", () => {
  assert.equal(isLargeTextPaste("x".repeat(1999)), false);
  assert.equal(isLargeTextPaste("x".repeat(2000)), true);
  assert.equal(isLargeTextPaste(`${"l\n".repeat(23)}x`), false);
  assert.equal(isLargeTextPaste(`${"l\n".repeat(24)}x`), true);
});

test("attachText uploads as pasted-context.txt for the given project/session", async () => {
  const posts: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const prev = globalThis.fetch;
  (globalThis as { fetch?: unknown }).fetch = async (url: string, init?: RequestInit) => {
    const u = new URL(String(url), "http://localhost/");
    let body: Record<string, unknown> | undefined;
    if (init?.body && typeof init.body === "string") {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { /* ignore */ }
    }
    posts.push({ path: u.pathname, ...(body ? { body } : {}) });
    if (u.pathname.includes("/files/upload")) {
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "{}" };
    }
    if (u.pathname.includes("/files/stat")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ path: u.searchParams.get("path"), kind: "file", size: 11, mime: "text/plain" }),
        text: async () => "",
      };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
  };
  try {
    const result = await attachText("proj-origin", "sess-origin", "hello paste");
    assert.equal(result.ok, true);
    const upload = posts.find((p) => p.path.includes("/files/upload"));
    assert.ok(upload?.body);
    assert.equal(upload!.body!.projectId, "proj-origin");
    assert.equal(upload!.body!.sessionId, "sess-origin");
    assert.match(String(upload!.body!.path), /pasted-context\.txt$/);
  } finally {
    (globalThis as { fetch?: unknown }).fetch = prev;
  }
});

test("lost upload responses reuse one stable destination and native staging cleans only after stat proof", async () => {
  setClientReliabilityContext({ connectionScope: "connection-files", spaceId: "default" });
  setClientReliabilityProject("project-files");
  const previousFetch = globalThis.fetch;
  const paths: string[] = [];
  let uploads = 0;
  let statCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const body = init?.body && typeof init.body === "string"
      ? JSON.parse(init.body) as { path?: string }
      : {};
    if (url.pathname === "/api/files/upload") {
      uploads += 1;
      paths.push(String(body.path));
      throw new TypeError("response lost");
    }
    if (url.pathname === "/api/files/stat") {
      statCalls += 1;
      const path = url.searchParams.get("path") ?? "";
      paths.push(path);
      if (statCalls === 1) {
        return new Response(JSON.stringify({ error: "not-found", message: "missing" }), { status: 404 });
      }
      return new Response(JSON.stringify({ path, kind: "file", size: 0, mime: "text/plain" }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  let removed = 0;
  try {
    const result = await attachNativeStagedUpload("project-files", "session-files", {
      id: "d2719d26-743e-4f7f-8cb0-55c3e5ad5d7b",
      stagingPath: "polyth-staging/d2719d26-743e-4f7f-8cb0-55c3e5ad5d7b-hostile.txt",
      name: "../ hostile.txt",
      mimeType: "text/plain",
      size: 0,
      lastModified: 1,
    }, {
      read: async () => new File([], "hostile.txt", { type: "text/plain" }),
      remove: async () => { removed += 1; },
    });
    assert.equal(result.ok, true);
    assert.equal(uploads, 1, "response loss never generated a second upload");
    assert.ok(paths.every((path) => !path.includes("..") && path.includes("d2719d26-743e-4f7f-8cb0-55c3e5ad5d7b")));
    assert.equal(nativeStagedAttachments("session-files").length, 0);
    assert.equal(removed, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("a disappeared native staged source stays recoverable metadata", async () => {
  setClientReliabilityContext({ connectionScope: "connection-files", spaceId: "default" });
  setClientReliabilityProject("project-files");
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ error: "not-found", message: "missing" }),
    { status: 404 },
  )) as typeof fetch;
  try {
    const result = await attachNativeStagedUpload("project-files", "session-missing", {
      id: "f2719d26-743e-4f7f-8cb0-55c3e5ad5d7b",
      stagingPath: "polyth-staging/f2719d26-743e-4f7f-8cb0-55c3e5ad5d7b-missing.bin",
      name: "missing.bin",
      mimeType: "application/octet-stream",
      size: 1,
      lastModified: 1,
    }, {
      read: async () => { throw new Error("staged source disappeared"); },
      remove: async () => { throw new Error("must not clean unconfirmed source"); },
    });
    assert.equal(result.ok, false);
    assert.equal(nativeStagedAttachments("session-missing").length, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("server/account switch during upload retains the staged file only in its original scope", async () => {
  setClientReliabilityContext({ connectionScope: "connection-upload-a", spaceId: "default" });
  setClientReliabilityProject("project-files");
  setActiveBrowserAccount("usr_user1");
  const previousFetch = globalThis.fetch;
  let releaseUpload: (() => void) | undefined;
  let uploadStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { uploadStarted = resolve; });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/files/stat") {
      return new Response(JSON.stringify({ error: "not-found", message: "missing" }), { status: 404 });
    }
    if (url.pathname === "/api/files/upload") {
      uploadStarted?.();
      await new Promise<void>((resolve) => { releaseUpload = resolve; });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  let removed = 0;
  const source = {
    id: "a2719d26-743e-4f7f-8cb0-55c3e5ad5d7b",
    stagingPath: "polyth-staging/a2719d26-743e-4f7f-8cb0-55c3e5ad5d7b-file.txt",
    name: "file.txt",
    mimeType: "text/plain",
    size: 1,
    lastModified: 1,
  };
  try {
    const attaching = attachNativeStagedUpload("project-files", "session-switch", source, {
      read: async () => new File(["x"], "file.txt", { type: "text/plain" }),
      remove: async () => { removed += 1; },
    });
    await started;
    setClientReliabilityContext({ connectionScope: "connection-upload-b", spaceId: "default" });
    setActiveBrowserAccount("usr_user2");
    releaseUpload?.();
    const result = await attaching;
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /context changed/i);
    assert.equal(removed, 0);
    assert.deepEqual(nativeStagedAttachments("session-switch"), []);

    setClientReliabilityContext({ connectionScope: "connection-upload-a", spaceId: "default" });
    setActiveBrowserAccount("usr_user1");
    assert.equal(nativeStagedAttachments("session-switch")[0]?.id, source.id);
    removeNativeStagedAttachment("session-switch", source.id);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("an upload for a chat with no project goes into that chat's own folder", async () => {
  setClientReliabilityContext({ connectionScope: "connection-room", spaceId: "default" });
  setClientReliabilityProject("project-room");
  const previousFetch = globalThis.fetch;
  const stored: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/files/upload") {
      stored.push((JSON.parse(String(init?.body)) as { path: string }).path);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    const path = url.searchParams.get("path") ?? "";
    // As the server answers: only what is stored exists.
    return stored.includes(path)
      ? new Response(JSON.stringify({ path, kind: "file", size: 1, mime: "text/plain" }), { status: 200 })
      : new Response(JSON.stringify({ error: "not-found", message: "missing" }), { status: 404 });
  }) as typeof fetch;
  setChatFolderProjects((projectId) => projectId === "project-room");
  try {
    const file = () => new File(["x"], "note.txt", { type: "text/plain" });
    const picked = await uploadInboxFile("project-room", "chat-1", file());
    assert.ok(picked.ok);
    assert.match(picked.ref.path!, /^_inbox\/chat-1\/[^/]+-note\.txt$/);
    const id = "b2719d26-743e-4f7f-8cb0-55c3e5ad5d7b";
    const native = await attachNativeStagedUpload("project-room", "chat-1", {
      id, stagingPath: `polyth-staging/${id}-note.txt`, name: "note.txt",
      mimeType: "text/plain", size: 1, lastModified: 1,
    }, { read: async () => file(), remove: async () => {} });
    assert.ok(native.ok);
    assert.equal(native.ref.path, `_inbox/chat-1/${id}-note.txt`);
    const ordinary = await uploadInboxFile("project-files", "chat-1", file());
    assert.ok(ordinary.ok);
    assert.match(ordinary.ref.path!, /^_inbox\/[^/]+-note\.txt$/);
    assert.deepEqual(stored, [picked.ref.path, native.ref.path, ordinary.ref.path]);
  } finally {
    setChatFolderProjects(() => false);
    clearAttachments("chat-1");
    globalThis.fetch = previousFetch;
  }
});

test("pending attachments: add, dedupe, remove, take clears", () => {
  const sid = "sess-a";
  const a = ref({ id: "x1" });
  assert.ok(addAttachment(sid, a));
  // same path+range dedupes silently
  assert.ok(addAttachment(sid, ref({ id: "x2" })));
  assert.equal(pendingAttachments(sid).length, 1);
  const b = ref({ id: "x3", path: "b.txt", name: "b.txt" });
  addAttachment(sid, b);
  assert.equal(pendingAttachments(sid).length, 2);
  removeAttachment(sid, "x1");
  assert.deepEqual(pendingAttachments(sid).map((r) => r.id), ["x3"]);
  const taken = takeAttachments(sid);
  assert.equal(taken.length, 1);
  assert.equal(pendingAttachments(sid).length, 0);
});

test("pills persist in the one scoped versioned draft record and cap at the limit", () => {
  const sid = "sess-b";
  addAttachment(sid, ref({ id: "p1" }));
  const persisted = [...mem.entries()].find(([key, value]) => key.startsWith("polyth.client.v1.") && value.includes('"p1"'));
  assert.ok(persisted, "attachment belongs to a versioned scoped draft record");
  assert.equal((JSON.parse(persisted![1]) as { v?: unknown; attachments?: AttachmentRef[] }).v, 1);
  assert.equal((JSON.parse(persisted![1]) as { attachments?: AttachmentRef[] }).attachments?.[0]?.id, "p1");
  assert.equal([...mem.keys()].some((key) => key.startsWith("polyth.draft.att.")), false);

  clearAttachments(sid);
  assert.equal([...mem.values()].some((value) => value.includes('"p1"')), false);

  for (let i = 0; i < MAX_PENDING_ATTACHMENTS + 3; i++) {
    addAttachment("sess-cap", ref({ id: `c${i}`, path: `f${i}.txt` }));
  }
  assert.equal(pendingAttachments("sess-cap").length, MAX_PENDING_ATTACHMENTS);
});

test("no-session pills persist in the active project scoped draft record", () => {
  addAttachment(null, ref({ id: "hero" }));
  assert.equal(pendingAttachments(null).length, 1);
  assert.ok([...mem.entries()].some(([key, value]) => key.startsWith("polyth.client.v1.") && value.includes('"hero"')));
  assert.ok(![...mem.keys()].some((k) => k.startsWith("polyth.draft.att.")));
  assert.equal(takeAttachments(null)[0]?.id, "hero");
});

test("browser context attaches to the hero composer without a session", () => {
  const attached = attachBrowserContext(null, {
    id: "ctx-hero",
    type: "page",
    browserSessionId: "b1",
    projectId: "p1",
    frameRevision: 1,
    url: "https://example.com/settings",
    title: "Example Domain",
    viewport: { width: 390, height: 844 },
    capturedAt: "2026-09-06T00:00:00.000Z",
  });
  assert.equal(attached.ok, true);
  assert.equal(pendingAttachments(null)[0]?.kind, "browser-context");
  assert.equal(pendingAttachments(null)[0]?.name, "Example Domain");
  assert.equal(takeAttachments(null)[0]?.id, "ctx-hero");
});

test("discarding a browser-context chip deletes managed artifacts", async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    const attached = attachBrowserContext("sess-del", {
      id: "ctx-del",
      type: "element",
      browserSessionId: "b1",
      projectId: "p1",
      frameRevision: 2,
      url: "https://example.com/settings",
      title: "Settings",
      viewport: { width: 390, height: 844 },
      capturedAt: "2026-09-06T00:00:00.000Z",
      screenshot: { id: "shot-del", mime: "image/jpeg", size: 12 },
      crop: { id: "crop-del", mime: "image/jpeg", size: 8 },
    });
    assert.equal(attached.ok, true);
    removeAttachment("sess-del", "ctx-del");
    await Promise.resolve();
    assert.equal(pendingAttachments("sess-del").length, 0);
    assert.ok(calls.some((call) => call === "DELETE /api/browser/artifacts?id=shot-del"));
    assert.ok(calls.some((call) => call === "DELETE /api/browser/artifacts?id=crop-del"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a detached file keeps what it points at and goes back where it was", async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const session = "sess-detach";
  try {
    clearAttachments(session);
    const first = ref({ id: "first", path: "first.txt" });
    const last = ref({ id: "last", path: "last.txt" });
    addAttachment(session, first);
    assert.equal(attachBrowserContext(session, {
      id: "ctx-keep",
      type: "element",
      browserSessionId: "b1",
      projectId: "p1",
      frameRevision: 2,
      url: "https://example.com/settings",
      title: "Settings",
      viewport: { width: 390, height: 844 },
      capturedAt: "2026-09-06T00:00:00.000Z",
      screenshot: { id: "shot-keep", mime: "image/jpeg", size: 12 },
    }).ok, true);
    addAttachment(session, last);

    const detached = detachAttachment(session, "ctx-keep");
    await Promise.resolve();
    assert.equal(detached?.id, "ctx-keep");
    assert.deepEqual(pendingAttachments(session).map((item) => item.id), ["first", "last"]);
    assert.deepEqual(calls, [], "its capture stays: the tray may still put the file back");
    assert.equal(detachAttachment(session, "ctx-keep"), undefined, "a file the draft no longer holds is not detached twice");

    assert.equal(insertAttachment(session, detached!, 1), true);
    assert.deepEqual(pendingAttachments(session).map((item) => item.id), ["first", "ctx-keep", "last"]);
    assert.equal(insertAttachment(session, detached!, 0), true, "a file the draft already holds is not added twice");
    assert.equal(pendingAttachments(session).length, 3);

    // The same file added again in the meantime is the one the draft keeps.
    const again = detachAttachment(session, "first")!;
    addAttachment(session, ref({ id: "first-again", path: "first.txt" }));
    assert.equal(insertAttachment(session, again, 0), true);
    assert.deepEqual(pendingAttachments(session).map((item) => item.id), ["ctx-keep", "last", "first-again"]);

    const beyond = detachAttachment(session, "last")!;
    assert.equal(insertAttachment(session, beyond, 99), true, "a place past the end is the end");
    assert.equal(pendingAttachments(session).at(-1)?.id, "last");

    seedAttachments(session, Array.from({ length: MAX_PENDING_ATTACHMENTS }, (_, index) => ref({ id: `full-${index}`, path: `full-${index}.txt` })));
    assert.equal(insertAttachment(session, ref({ id: "over", path: "over.txt" }), 0), false, "a full draft takes nothing back");
    assert.equal(pendingAttachments(session).length, MAX_PENDING_ATTACHMENTS);
  } finally {
    clearAttachments(session);
    globalThis.fetch = originalFetch;
  }
});

test("recalled attachments seed the composer without uploading", () => {
  const recalled = ref({ id: "hist", path: "_inbox/shot.png", name: "shot.png" });
  seedAttachments("sess-hist", [recalled]);
  assert.deepEqual(pendingAttachments("sess-hist"), [recalled]);
  removeAttachment("sess-hist", "hist");
  assert.equal(pendingAttachments("sess-hist").length, 0);
});

test("takeAttachments sends canonical draft pills and clears the store", () => {
  const draft = ref({ id: "draft", path: "draft.txt", name: "draft.txt" });
  seedAttachments("sess-send", [draft]);
  const taken = takeAttachments("sess-send");
  assert.equal(taken[0]?.id, "draft");
  assert.equal(pendingAttachments("sess-send").length, 0);
  addAttachment("sess-send", taken[0]!);
  assert.equal(pendingAttachments("sess-send")[0]?.id, "draft");
});

test("attachment IDs fall back when randomUUID is unavailable", () => {
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { getRandomValues: (bytes: Uint8Array) => bytes.fill(0) },
  });
  try {
    assert.equal(newAttachmentId(), "00000000-0000-4000-8000-000000000000");
  } finally {
    if (cryptoDescriptor) Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
    else delete (globalThis as { crypto?: unknown }).crypto;
  }
});

test("reducer surfaces attachments on user messages; junk rows are dropped", () => {
  let seq = 0;
  const ev = (type: string, data: JsonObject): SessionEvent => ({
    id: `e${++seq}`, sessionId: "s1", seq, time: seq, type, data, v: 1,
  });
  const refs = [
    { id: "a1", name: "a.txt", mime: "text/plain", size: 4, kind: "file", path: "a.txt" },
    { junk: true },
  ];
  const model = buildModel([ev("user/message", { text: "see file", attachments: refs as unknown as JsonObject[] })]);
  const user = model.messages[0]!;
  assert.equal(user.kind, "user");
  const atts = (user as { attachments?: AttachmentRef[] }).attachments;
  assert.equal(atts?.length, 1);
  assert.equal(atts?.[0]?.name, "a.txt");
});

test("a file of any size uploads in pieces, and the desktop app on its own server attaches it in place", async () => {
  setClientReliabilityContext({ connectionScope: "connection-big", spaceId: "default" });
  setClientReliabilityProject("project-big");
  const previousFetch = globalThis.fetch;
  const host = globalThis as { window?: unknown };
  const previousWindow = host.window;
  const size = 2 * UPLOAD_PART_BYTES + 5;
  const big = new File([new Uint8Array(size).fill(7)], "dump.zip", { type: "application/zip", lastModified: 1234 });
  let calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  let failNextPiece = false;
  let localStatus = 200;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    calls.push({ path: url.pathname, body });
    if (url.pathname === "/api/files/upload-part" && failNextPiece && body.offset === UPLOAD_PART_BYTES) {
      failNextPiece = false;
      return new Response(JSON.stringify({ error: "unavailable", message: "busy" }), { status: 503 });
    }
    if (url.pathname === "/api/files/upload-local" && localStatus !== 200) {
      return new Response(JSON.stringify({ error: "forbidden", message: "not here" }), { status: localStatus });
    }
    if (url.pathname === "/api/files/stat") {
      return new Response(JSON.stringify({ path: url.searchParams.get("path"), kind: "file", size, mime: "application/zip" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  try {
    // A browser: pieces, one transient failure retried, never one huge body.
    failNextPiece = true;
    const sent = await uploadInboxFile("project-big", "session-big", big);
    assert.equal(sent.ok, true);
    assert.equal(sent.ok && sent.ref.size, size);
    const pieces = calls.filter((call) => call.path === "/api/files/upload-part");
    assert.deepEqual(pieces.map((call) => call.body.offset), [0, UPLOAD_PART_BYTES, UPLOAD_PART_BYTES, 2 * UPLOAD_PART_BYTES]);
    assert.ok(pieces.every((call) => call.body.total === size && call.body.path === pieces[0]!.body.path));
    assert.equal(Buffer.from(String(pieces.at(-1)!.body.base64), "base64").length, 5);
    assert.ok(!calls.some((call) => call.path === "/api/files/upload" || call.path === "/api/files/upload-local"));

    // The desktop app showing its own server: the file is attached where it sits.
    host.window = { polythDesktop: { surface: "local", pathForFile: () => "/home/person/Downloads/dump.zip" } };
    calls = [];
    const placed = await uploadInboxFile("project-big", "session-big", big);
    assert.equal(placed.ok, true);
    const local = calls.filter((call) => call.path === "/api/files/upload-local");
    assert.equal(local.length, 1);
    assert.deepEqual(
      (({ source, size: declared, lastModified }) => ({ source, size: declared, lastModified }))(local[0]!.body),
      { source: "/home/person/Downloads/dump.zip", size, lastModified: 1234 },
    );
    assert.ok(!calls.some((call) => call.path === "/api/files/upload-part"));

    // Refused (not the owner, or not this computer): the bytes are sent instead.
    localStatus = 403;
    calls = [];
    assert.equal((await uploadInboxFile("project-big", "session-big", big)).ok, true);
    assert.equal(calls.filter((call) => call.path === "/api/files/upload-part").length, 3);

    // Another server's window never learns where the file sits.
    host.window = { polythDesktop: { surface: "remote", pathForFile: () => "/home/person/Downloads/dump.zip" } };
    calls = [];
    assert.equal((await uploadInboxFile("project-big", "session-big", big)).ok, true);
    assert.ok(!calls.some((call) => call.path === "/api/files/upload-local"));
  } finally {
    globalThis.fetch = previousFetch;
    host.window = previousWindow;
  }
});
