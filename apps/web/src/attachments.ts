// Pending composer attachments. The per-session draft owns text AND pills:
// pills survive session switches via localStorage and clear together on send.
// A chat's pills sync to the server with its text (metadata only; the bytes
// are already uploaded), so another device opens the same draft.
// Key "" holds the no-session (hero) composer's pills until a session exists.
import { useCallback, useSyncExternalStore } from "react";
import type { AttachmentRef, BrowserContext } from "@polyth/contracts";
import { browserContextMime } from "@polyth/contracts";
import { api, errorCodeOf, UPLOAD_PART_BYTES } from "@polyth/session/web-api";
import { localDesktopBridge } from "./desktopBridge.ts";
import { tr } from "./i18n/index.ts";
import { flushClientPersistence } from "./clientPersistence.ts";
import {
  hydrateScopedDraftRecord,
  loadScopedDraftRecord,
  recordLocalAttachmentEdit,
  registerNativeStagedAttachment,
  removeNativeStagedAttachment,
  scopedDraftCacheKey,
  type NativeStagedAttachment,
  updateScopedDraftRecord,
} from "./draftRecord.ts";

export const MAX_PENDING_ATTACHMENTS = 50;
const EMPTY: AttachmentRef[] = [];

/** Browser-compatible UUID for attachment references. Some embedded WebViews
 * expose `crypto` but do not implement `crypto.randomUUID()`. */
export function newAttachmentId(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();

  if (typeof cryptoApi?.getRandomValues === "function") {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  // Attachment IDs are local UI references; retain a collision-resistant
  // fallback for older WebViews without Web Crypto.
  return `attachment-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

interface Entry { refs: AttachmentRef[]; listeners: Set<() => void> }
const entries = new Map<string, Entry>();
const MAX_ATTACHMENT_ENTRIES = 64;

const keyOf = (sessionId: string | null | undefined): string => scopedDraftCacheKey(sessionId);

function loadPersisted(sessionId: string | null | undefined): AttachmentRef[] {
  return loadScopedDraftRecord(sessionId).attachments;
}

function persist(sessionId: string | null | undefined, refs: AttachmentRef[]): void {
  // A chat's pills are a draft edit the server must catch up with; the
  // new-chat composer has no server draft yet.
  if (sessionId) recordLocalAttachmentEdit(sessionId, refs);
  else updateScopedDraftRecord(sessionId, { attachments: refs });
}

function entry(key: string, sessionId: string | null | undefined): Entry {
  let e = entries.get(key);
  if (!e) {
    e = { refs: loadPersisted(sessionId), listeners: new Set() };
  }
  // Map iteration order is the LRU order. Subscribers pin their entry so a
  // mounted composer never observes an eviction during a context switch.
  entries.delete(key);
  entries.set(key, e);
  trimEntries(key);
  return e;
}

function trimEntries(protectedKey?: string): void {
  while (entries.size > MAX_ATTACHMENT_ENTRIES) {
    const stale = [...entries].find(([entryKey, value]) => entryKey !== protectedKey && value.listeners.size === 0)?.[0];
    if (!stale) return;
    entries.delete(stale);
  }
}

/** Test-only boundedness observation; no draft metadata is exposed. */
export const pendingAttachmentEntryCountForTest = (): number => entries.size;

function set(sessionId: string | null | undefined, refs: AttachmentRef[]): void {
  const key = keyOf(sessionId);
  const e = entry(key, sessionId);
  e.refs = refs;
  persist(sessionId, refs);
  for (const l of [...e.listeners]) l();
}

export function pendingAttachments(sessionId: string | null | undefined): AttachmentRef[] {
  const e = entry(keyOf(sessionId), sessionId);
  return e.refs.length > 0 ? e.refs : EMPTY;
}

/** The same file/range, the same link or the same browser context. */
function sameAttachment(left: AttachmentRef, right: AttachmentRef): boolean {
  if (left.id === right.id) return true;
  if (left.kind === "browser-context" || right.kind === "browser-context") {
    return left.kind === "browser-context" && right.kind === "browser-context" && left.id === right.id;
  }
  if (left.kind === "url" || right.kind === "url") return left.url === right.url;
  return left.path === right.path && (left.repositoryId ?? "primary") === (right.repositoryId ?? "primary")
    && JSON.stringify(left.range ?? null) === JSON.stringify(right.range ?? null);
}

export function addAttachment(sessionId: string | null | undefined, ref: AttachmentRef): boolean {
  const key = keyOf(sessionId);
  const cur = entry(key, sessionId).refs;
  if (cur.length >= MAX_PENDING_ATTACHMENTS) return false;
  // dedupe: an attachment the draft already holds is a no-op
  if (cur.some((r) => sameAttachment(r, ref))) return true;
  set(sessionId, [...cur, ref]);
  return true;
}

/** Take a file out of the draft and keep what it points at: the composer's
 *  tray may still put it back (`insertAttachment`), and discards it itself
 *  once it no longer offers to. */
export function detachAttachment(sessionId: string | null | undefined, id: string): AttachmentRef | undefined {
  const key = keyOf(sessionId);
  const refs = entry(key, sessionId).refs;
  const removed = refs.find((r) => r.id === id);
  if (removed) set(sessionId, refs.filter((r) => r.id !== id));
  return removed;
}

/** Put a detached file back at the place it had among the draft's files. */
export function insertAttachment(sessionId: string | null | undefined, ref: AttachmentRef, index: number): boolean {
  const key = keyOf(sessionId);
  const cur = entry(key, sessionId).refs;
  // Added again in the meantime: the draft already holds it.
  if (cur.some((r) => sameAttachment(r, ref))) return true;
  if (cur.length >= MAX_PENDING_ATTACHMENTS) return false;
  const next = cur.slice();
  next.splice(Math.max(0, Math.min(index, next.length)), 0, ref);
  set(sessionId, next);
  return true;
}

export function removeAttachment(sessionId: string | null | undefined, id: string): void {
  discardBrowserArtifacts(detachAttachment(sessionId, id));
}

/** Best-effort delete of managed capture files when a draft chip is discarded. */
export function discardBrowserArtifacts(ref: AttachmentRef | undefined): void {
  if (!ref || ref.kind !== "browser-context") return;
  const ids = [ref.browserContext?.screenshot?.id, ref.browserContext?.crop?.id]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const artifactId of ids) {
    void fetch(`/api/browser/artifacts?id=${encodeURIComponent(artifactId)}`, { method: "DELETE" }).catch(() => undefined);
  }
}

export function clearAttachments(sessionId: string | null | undefined): void {
  set(sessionId, []);
}

/** Replace a session's pending pills wholesale (marker-owned composer seeds:
 *  rewind/fork drafts restore the excluded prompt's exact attachments). */
export function seedAttachments(sessionId: string | null | undefined, refs: AttachmentRef[]): void {
  set(sessionId, refs);
}

/** Native process-restart hook: hydrate metadata only, never attachment bytes. */
export async function hydratePendingAttachments(sessionId: string | null): Promise<AttachmentRef[]> {
  const refs = (await hydrateScopedDraftRecord(sessionId)).attachments;
  const e = entry(keyOf(sessionId), sessionId);
  e.refs = refs;
  for (const listener of [...e.listeners]) listener();
  return refs;
}

/** Show what the draft record now holds (a draft adopted from another
 *  device). Listeners hear only a real change. */
export function reloadPendingAttachments(sessionId: string): void {
  const e = entries.get(keyOf(sessionId));
  if (!e) return;
  const refs = loadPersisted(sessionId);
  if (refs.length === e.refs.length && refs.every((ref, index) => ref.id === e.refs[index]!.id)) return;
  e.refs = refs;
  for (const listener of [...e.listeners]) listener();
}

/** Read-and-clear for send: the returned refs go on the wire, the pills go away. */
export function takeAttachments(sessionId: string | null | undefined): AttachmentRef[] {
  const key = keyOf(sessionId);
  const refs = entry(key, sessionId).refs;
  if (refs.length > 0) set(sessionId, []);
  return refs;
}

export function usePendingAttachments(sessionId: string | null | undefined): AttachmentRef[] {
  const key = keyOf(sessionId);
  const subscribe = useCallback((listener: () => void) => {
    const e = entry(key, sessionId);
    e.listeners.add(listener);
    return () => { e.listeners.delete(listener); trimEntries(); };
  }, [key, sessionId]);
  const snapshot = useCallback(() => pendingAttachments(sessionId), [key, sessionId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The same subscription outside React (a package watching its own files in a
 *  draft). The listener runs after every change to that draft's pills. */
export function subscribePendingAttachments(sessionId: string | null | undefined, listener: () => void): () => void {
  const e = entry(keyOf(sessionId), sessionId);
  e.listeners.add(listener);
  return () => { e.listeners.delete(listener); trimEntries(); };
}

// ---------------------------------------------------------------- builders

const basename = (p: string): string => p.split("/").pop() || p;

export type AttachResult = { ok: true; ref: AttachmentRef } | { ok: false; reason: string };

/** Stat-verified description of a project file as an attachment, added to
 *  no draft. Deleted files refuse here (and again server-side at send time). */
async function describeProjectFile(
  projectId: string,
  sessionId: string | null | undefined,
  path: string,
  range?: [number, number],
  refId = newAttachmentId(),
  /** The pill's display name. Uploads store bytes under an id-prefixed
   *  `_inbox/` path; that storage detail is not a name worth showing. */
  displayName = basename(path),
  repositoryId?: string,
): Promise<AttachResult> {
  // Resolve against the session's worktree so the pill points at the same
  // bytes the agent sees.
  const sid = sessionId ?? undefined;
  let st: { kind: "file" | "dir"; size: number; mime?: string };
  try {
    st = await api.filesStat(projectId, path, sid, repositoryId);
  } catch {
    return { ok: false, reason: tr("attachments.fileNotFoundValue", { path }) };
  }
  if (st.kind !== "file") {
    return { ok: false, reason: tr("attachments.notAFileValue", { path }) };
  }
  const mime = st.mime || "application/octet-stream";
  const ref: AttachmentRef = {
    id: refId,
    name: range ? `${displayName} (${range[0]}–${range[1]})` : displayName,
    mime,
    size: st.size,
    kind: range ? "range" : mime.startsWith("image/") ? "image" : "file",
    path,
    ...(repositoryId ? { repositoryId } : {}),
    url: api.filesRawUrl(projectId, path, sid, repositoryId),
    ...(range ? { range } : {}),
  };
  return { ok: true, ref };
}

/** Stat-verified project-file attachment, added to the draft of `sessionId`. */
export async function attachProjectFile(
  projectId: string,
  sessionId: string | null | undefined,
  path: string,
  range?: [number, number],
  refId = newAttachmentId(),
  expectedScopeKey = scopedDraftCacheKey(sessionId),
  displayName = basename(path),
  repositoryId?: string,
): Promise<AttachResult> {
  const described = await describeProjectFile(projectId, sessionId, path, range, refId, displayName, repositoryId);
  if (!described.ok) return described;
  if (scopedDraftCacheKey(sessionId) !== expectedScopeKey) {
    return { ok: false, reason: "Attachment context changed before completion; the result was not added to another draft." };
  }
  if (!addAttachment(sessionId, described.ref)) {
    return {
      ok: false,
      reason: tr("attachments.atMostValueAttachmentsPerMessage", {
        count: MAX_PENDING_ATTACHMENTS,
      }),
    };
  }
  return described;
}

/** Uploads in flight at once. A drop of dozens of files reads each one whole
 *  into memory before sending it; a few at a time keeps a phone's memory and
 *  its one connection usable while the rest wait their turn. */
const UPLOAD_CONCURRENCY = 4;
let uploadsRunning = 0;
const uploadQueue: Array<() => void> = [];

async function withUploadSlot<T>(run: () => Promise<T>): Promise<T> {
  if (uploadsRunning >= UPLOAD_CONCURRENCY) {
    await new Promise<void>((resolve) => uploadQueue.push(resolve));
  }
  uploadsRunning += 1;
  try {
    return await run();
  } finally {
    uploadsRunning -= 1;
    uploadQueue.shift()?.();
  }
}

/** Whether a project keeps each chat's uploads in a folder of that chat: the
 *  one holding chats that belong to no project. The store answers. */
let keepsChatFolders: (projectId: string) => boolean = () => false;
export function setChatFolderProjects(lookup: (projectId: string) => boolean): void {
  keepsChatFolders = lookup;
}

/** Where an upload stored as `file` goes. */
function inboxPath(projectId: string, sessionId: string | null | undefined, file: string): string {
  return sessionId && keepsChatFolders(projectId) ? `_inbox/${sessionId}/${file}` : `_inbox/${file}`;
}

/** Store a desktop/pasted file under `_inbox/` and describe the stored copy,
 *  without adding it to any draft (a composer that keeps its own pills, such
 *  as an agent's page, takes the result). Any format is accepted. */
export function uploadInboxFile(
  projectId: string,
  sessionId: string | null | undefined,
  file: File,
  displayName?: string,
): Promise<AttachResult> {
  return withUploadSlot(() => storeInboxFile(projectId, sessionId, file, displayName));
}

async function storeInboxFile(
  projectId: string,
  sessionId: string | null | undefined,
  file: File,
  displayName?: string,
): Promise<AttachResult> {
  const safeName = (file.name || "pasted").replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "pasted";
  const id = newAttachmentId();
  const rel = inboxPath(projectId, sessionId, `${id}-${safeName}`);
  const describe = () => describeProjectFile(projectId, sessionId, rel, undefined, id, displayName ?? safeName);
  // The desktop app showing its own server: a big file is attached where it
  // sits instead of being sent. Any refusal (not the owner, not this
  // computer, a remote project) falls through to an ordinary upload.
  const source = file.size > UPLOAD_PART_BYTES ? localDesktopBridge()?.pathForFile?.(file) : undefined;
  if (source) {
    try {
      await api.filesUploadLocal(projectId, rel, { path: source, size: file.size, lastModified: file.lastModified }, sessionId ?? undefined);
      return await describe();
    } catch {
      // Send the bytes instead.
    }
  }
  try {
    await api.filesUpload(projectId, rel, file, sessionId ?? undefined);
  } catch (err) {
    // A lost upload response is not permission to choose a new destination.
    // A read-only stat can prove the stable destination already arrived.
    try {
      const existing = await api.filesStat(projectId, rel, sessionId ?? undefined);
      if (existing.kind !== "file" || existing.size !== file.size) {
        return { ok: false, reason: `${safeName} has a conflicting server copy; it was not uploaded again.` };
      }
    } catch {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
  return describe();
}

/** Upload a desktop/pasted file into _inbox/, then attach the stored copy. */
export async function attachUpload(
  projectId: string,
  sessionId: string | null | undefined,
  file: File,
  displayName?: string,
): Promise<AttachResult> {
  const expectedScopeKey = scopedDraftCacheKey(sessionId);
  const full = {
    ok: false as const,
    reason: tr("attachments.atMostValueAttachmentsPerMessage", { count: MAX_PENDING_ATTACHMENTS }),
  };
  // A file past the limit is refused before its bytes leave the device.
  if (pendingAttachments(sessionId).length >= MAX_PENDING_ATTACHMENTS) return full;
  const uploaded = await uploadInboxFile(projectId, sessionId, file, displayName);
  if (!uploaded.ok) return uploaded;
  if (scopedDraftCacheKey(sessionId) !== expectedScopeKey) {
    return { ok: false, reason: "Attachment context changed before completion; the result was not added to another draft." };
  }
  if (!addAttachment(sessionId, uploaded.ref)) {
    return {
      ok: false,
      reason: tr("attachments.atMostValueAttachmentsPerMessage", {
        count: MAX_PENDING_ATTACHMENTS,
      }),
    };
  }
  return uploaded;
}

type NativeStagedSource = Omit<NativeStagedAttachment, "destination">;

/** Recoverable native upload. The scoped draft stores only metadata; bytes
 * stay in app-owned staging and are read under the native bridge's hard cap.
 * Every retry first proves destination absence or reuses an exact-size copy. */
export async function attachNativeStagedUpload(
  projectId: string,
  sessionId: string | null | undefined,
  source: NativeStagedSource,
  native: {
    read(metadata: NativeStagedSource): Promise<File>;
    remove(metadata: Pick<NativeStagedSource, "stagingPath">): Promise<void>;
  },
): Promise<AttachResult> {
  const scopeKey = scopedDraftCacheKey(sessionId);
  let staged: NativeStagedAttachment;
  try {
    staged = registerNativeStagedAttachment(sessionId, source);
    // Process death after this point must leave enough metadata to resume the
    // exact destination without re-picking or generating another upload ID.
    await flushClientPersistence();
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const destination = inboxPath(projectId, sessionId, staged.destination.slice("_inbox/".length));
  const stillCurrent = () => scopedDraftCacheKey(sessionId) === scopeKey;
  const finish = async (): Promise<AttachResult> => {
    if (!stillCurrent()) return { ok: false, reason: "Attachment context changed; the staged copy was retained." };
    const attached = await attachProjectFile(projectId, sessionId, destination, undefined, staged.id, scopeKey, staged.name);
    if (!attached.ok) return attached;
    removeNativeStagedAttachment(sessionId, staged.id);
    // Persist the attachment pill + staged-metadata removal before deleting
    // the only app-owned byte copy. Per-record write ordering keeps this final.
    await flushClientPersistence();
    await native.remove(staged);
    return attached;
  };

  try {
    const existing = await api.filesStat(projectId, destination, sessionId ?? undefined);
    if (existing.kind !== "file" || existing.size !== staged.size) {
      return { ok: false, reason: `${staged.name} has a conflicting server copy; the staged file was retained.` };
    }
    return await finish();
  } catch (error) {
    if (errorCodeOf(error) !== "not-found") {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  if (!stillCurrent()) return { ok: false, reason: "Attachment context changed; the staged copy was retained." };
  let file: File;
  try {
    file = await native.read(source);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    await api.filesUpload(projectId, destination, file, sessionId ?? undefined);
  } catch (uploadError) {
    // Response loss is resolved only by authoritative stat. If absent or the
    // server is unreachable, retain the same metadata/path for restart retry.
    try {
      const existing = await api.filesStat(projectId, destination, sessionId ?? undefined);
      if (existing.kind === "file" && existing.size === staged.size) return await finish();
      return { ok: false, reason: `${staged.name} has a conflicting server copy; the staged file was retained.` };
    } catch {
      return { ok: false, reason: uploadError instanceof Error ? uploadError.message : String(uploadError) };
    }
  }
  return await finish();
}

const nativeRecoveryInFlight = new Map<string, Promise<AttachResult[]>>();

/** Process-restart hook. Sequential reads keep the bounded compatibility
 * allocation to one file, and the same stable destination is reused. */
export function recoverNativeStagedUploads(
  projectId: string,
  sessionId: string | null | undefined,
  native: Parameters<typeof attachNativeStagedUpload>[3],
): Promise<AttachResult[]> {
  const key = scopedDraftCacheKey(sessionId);
  const current = nativeRecoveryInFlight.get(key);
  if (current) return current;
  const run = (async () => {
    const staged = loadScopedDraftRecord(sessionId).nativeStaged ?? [];
    const results: AttachResult[] = [];
    for (const source of staged) {
      if (scopedDraftCacheKey(sessionId) !== key) {
        results.push({ ok: false, reason: "Attachment context changed; remaining staged files were retained." });
        break;
      }
      results.push(await attachNativeStagedUpload(projectId, sessionId, source, native));
    }
    return results;
  })().finally(() => nativeRecoveryInFlight.delete(key));
  nativeRecoveryInFlight.set(key, run);
  return run;
}

export function isLargeTextPaste(text: string): boolean {
  return text.length >= 2000 || text.split("\n").length >= 25;
}

/** File name a large text paste is uploaded under; chips label it "Pasted text". */
export const PASTED_TEXT_NAME = "pasted-context.txt";

export async function attachText(
  projectId: string,
  sessionId: string | null | undefined,
  text: string,
): Promise<AttachResult> {
  return attachUpload(projectId, sessionId, new File([text], PASTED_TEXT_NAME, { type: "text/plain" }));
}

function clipChipLabel(value: string, max = 48): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Localized composer chip title. Contracts keep English/model-facing labels. */
export function browserContextChipTitle(ctx: BrowserContext): string {
  if (ctx.type === "text") {
    return clipChipLabel(ctx.quote || "") || tr("attachments.browserText");
  }
  if (ctx.type === "element") {
    return clipChipLabel(ctx.element?.name || ctx.element?.text || ctx.element?.tag || "")
      || tr("attachments.browserElement");
  }
  if (ctx.type === "area") return tr("attachments.browserArea");
  return clipChipLabel(ctx.title || "") || tr("attachments.browserPage");
}

/** Attach a first-class browser context to the composer draft (does not send). */
export function attachBrowserContext(
  sessionId: string | null | undefined,
  ctx: BrowserContext,
): AttachResult {
  const thumbId = ctx.crop?.id ?? ctx.screenshot?.id;
  const ref: AttachmentRef = {
    id: ctx.id,
    name: browserContextChipTitle(ctx),
    mime: browserContextMime(),
    size: ctx.crop?.size ?? ctx.screenshot?.size ?? 0,
    kind: "browser-context",
    browserContext: ctx,
    ...(thumbId ? { url: `/api/browser/artifacts?id=${encodeURIComponent(thumbId)}` } : {}),
  };
  if (!addAttachment(sessionId, ref)) {
    return {
      ok: false,
      reason: tr("attachments.atMostValueAttachmentsPerMessage", {
        count: MAX_PENDING_ATTACHMENTS,
      }),
    };
  }
  return { ok: true, ref };
}
