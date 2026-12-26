/**
 * Native transcript skeletons: recording, restoring and sweeping.
 *
 * Recording: after every terminal turn stop the recorder reads only the bytes
 * the harness appended to its transcript since the last capture, encodes them
 * as one skeleton frame against the canonical events that can stand in for
 * their long strings, and appends the frame to `native-skeletons/<sessionId>/`
 * in the Space's harness-runtime storage.
 *
 * Restoring: before a harness touches an existing native session, `restore`
 * rebuilds a transcript that is missing (swept by Polyth, or cleaned up by the
 * harness itself) at the exact path it had, byte for byte, or leaves it
 * missing when the rebuild does not verify.
 *
 * Continuity: `continuity` then decides whether a new process may continue
 * that native session: the file must be exactly what Polyth recorded after its
 * last turn stopped, and nothing may have happened in Polyth since that the
 * file lacks.
 *
 * Sweeping: in a Space whose policy keeps conversations only in Polyth, the
 * sweep removes the harness's copy of Polyth's own chats once nothing runs
 * them, they have been idle a while, they fall outside the quick-resume budget
 * and a full rebuild has just been proven identical. Imported chats (the
 * person's own terminal sessions) are never removed.
 *
 * Observation only towards turns: a failure is logged and never fails, delays
 * or reorders a turn. Work on one session is serialized; captures also run
 * one at a time across the server so a burst of finished turns cannot spike
 * CPU. See docs/architecture/multi-harness.md#native-transcript-skeletons.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, readlink, rename, rm, stat, truncate, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { SessionEvent, SessionProjection } from "@polyth/contracts";
import {
  SKELETON_REF_EVENT_TYPES,
  completeLinesEnd,
  createSkeletonRefIndex,
  decodeSkeletonRecords,
  encodeSkeletonFrame,
  encodeSkeletonRecord,
  rebuildNativeFile,
  resolveSkeletonRef,
  skeletonRefSources,
  type SkeletonFrame,
} from "./nativeSkeleton.ts";

/** A capture larger than this is skipped for good: such a file is not worth
 *  reading on the turn path, and a partial skeleton could never rebuild it. */
export const MAX_SKELETON_CAPTURE_BYTES = 128 * 1024 * 1024;
const EVENT_PAGE = 500;
/** A long capture is split into frames of about this size, with a yield to
 *  the event loop between them, so no transcript blocks the server for long. */
export const MAX_SKELETON_FRAME_BYTES = 2 * 1024 * 1024;
const SIDECAR_VERSION = 1;
/** Lines a harness flushes this long after Polyth recorded its turn stop
 *  still belong to that turn. */
export const TURN_FLUSH_GRACE_MS = 10_000;
/** More canonical events than this since the recorded stop is not checked. */
const MAX_CONTINUITY_EVENTS = 5_000;

/** Canonical events that may follow the recorded turn stop while the native
 *  transcript still holds everything the model saw: a prompt that waits for
 *  delivery, and records that are not part of model history. Anything else
 *  (another turn, a rewind, an edit, a compaction, a reset, a harness switch,
 *  an import, an uncertain operation) and any type not listed means the file
 *  may no longer match Polyth's history. */
const CONTINUITY_NEUTRAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "user/message",
  // What the next prompt carries, prepared before it is delivered.
  "context/memory-prepared",
  "context/memory-delivery",
  "context/people-prepared",
  "context/turn-prepared",
  "context/pinned",
  "context/unpinned",
  "behavior/instructions-applied",
  // Operation bookkeeping (the operations table is authoritative; an
  // uncertain or fenced one is not neutral).
  "mutation/prepared",
  "mutation/claimed",
  "mutation/confirmed",
  "mutation/rejected",
  "mutation/nonapplication-confirmed",
  "reconciliation/started",
  "reconciliation/completed",
  "workspace/checkpoint",
  "usage/recorded",
  "turn/abort-requested",
  "session/archived",
  "session/restored",
  "session/metadata-changed",
  "session/watch-fired",
  "session/title-generated",
  "session/wait-armed",
  "session/wait-ended",
  "session/pause-ended",
  "session/workspace-updated",
  "session/workspace-execution-released",
  // A scheduled run's marker: its prompt is a message and a turn of its own.
  "schedule/run-started",
  // The person's own terminal beside the chat; its output reaches no model,
  // and a `claude --resume` in it shows in the transcript's bytes.
  "terminal/created",
  "terminal/closed",
  "context/updated",
  "notification/added",
  "task/snapshot",
  "subagent/snapshot",
  "runtime/status-observed",
  "runtime/prompt-suggestion",
  "runtime/commands-changed",
  "runtime/background-tasks",
  "runtime/wake-requested",
  "queue/enqueued",
  "queue/edited",
  "delivery/fallback-queued",
  "permission/expired",
  "question/expired",
  "worktrees/changed",
  "presence/state",
  "dictation/state",
  "dictation/transcript",
  "dictation/ack",
  "dictation/error",
  "browser/frame",
  "browser/event",
  "client-settings/changed",
  "project-presentation/changed",
  "plugin/changed",
  "package/changed",
]);

/** Whether an event since the recorded stop leaves the native session of
 *  `harnessId` (one id per harness and account) as it was. A harness choice
 *  does when it resolved to that same harness: the event names the result, or
 *  an older one pinned the harness itself. An older Auto choice says neither. */
function continuityNeutral(event: SessionEvent, harnessId: string): boolean {
  if (CONTINUITY_NEUTRAL_EVENT_TYPES.has(event.type)) return true;
  if (event.type !== "harness/selection-changed") return false;
  const { selection, resolvedHarnessId } = event.data as { selection?: { mode?: unknown; harnessId?: unknown } | null; resolvedHarnessId?: unknown };
  if (resolvedHarnessId !== undefined) return resolvedHarnessId === harnessId;
  return selection?.mode === "pinned" && selection.harnessId === harnessId;
}

/** Waits between tries to replace a cursor file another program (a Windows
 *  virus scanner or indexer) holds open for a moment. */
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200];
const RENAME_RETRY_CODES: ReadonlySet<unknown> = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Why a new process may not continue a native session. */
export type NativeContinuityRefusal =
  | "disabled"
  | "no-session"
  | "private"
  | "leg-mismatch"
  | "binding-generation-only"
  | "no-skeleton"
  | "unattributed-bytes"
  | "transcript-changed"
  | "history-changed"
  | "failed";

export type NativeContinuityVerdict =
  | { readonly verified: true }
  | { readonly verified: false; readonly reason: NativeContinuityRefusal; readonly detail?: string };

/** Where a Space keeps conversations with harnesses. */
export interface NativeHistoryPolicy {
  /** `auto` (when a Space chose nothing): remove only the copies Polyth will
   *  never read again, an earlier leg's or one whose binding is
   *  `generation-only` (a leg that failed the continuity check, a private or
   *  remote one, a harness that never continues across processes), and the
   *  current files of private chats beyond `warmBytes`, which no harness
   *  cleans up.
   *  `polyth`: remove a harness's copy of its own chats once it can rebuild it.
   *  `both`: the harness keeps every copy. */
  mode: "auto" | "polyth" | "both";
  /** Bytes of native transcripts kept on disk for instant resume, most
   *  recently used first; the rest are rebuilt when a chat resumes. In
   *  `auto` only the current files of private chats count. */
  warmBytes: number;
  /** A transcript written more recently than this is never removed. */
  minIdleMs: number;
  /** The policy file was not understood: `auto` leaves private chats' current
   *  files alone. */
  keepPrivate?: true;
}

export const DEFAULT_NATIVE_HISTORY_POLICY: NativeHistoryPolicy = {
  mode: "auto",
  warmBytes: 1024 * 1024 * 1024,
  minIdleMs: 30 * 60 * 1000,
};

export interface NativeSkeletonRecorderDeps {
  projection(sessionId: string): Promise<SessionProjection | undefined>;
  /** Canonical events of `types` with seq > afterSeq, oldest first, at most `limit`. */
  events(sessionId: string, types: readonly string[], afterSeq: number, limit: number): Promise<readonly SessionEvent[]>;
  /** Every canonical event with seq > afterSeq, oldest first, at most `limit`.
   *  Absent means no native session is ever continued in a new process. */
  eventsAfter?(sessionId: string, afterSeq: number, limit: number): Promise<readonly SessionEvent[]>;
  /** Local transcript file of this harness's native session, if there is one
   *  here. For a private leg only the file Polyth keeps itself counts. */
  transcriptPath(harnessId: string, nativeSessionId: string, projection: SessionProjection): Promise<string | undefined>;
  /** Where the kept file of a private chat belongs now, there or not. Without
   *  it no private file is removed or rebuilt. */
  privatePath?(projection: SessionProjection, harnessId: string, nativeSessionId: string): string | undefined;
  /** Whether a transcript line is the harness's own bookkeeping, not
   *  conversation (HarnessProvider.nativeTranscriptBookkeeping). Absent: none is. */
  bookkeepingLine?(harnessId: string, line: string): boolean;
  /** Directory owned by this recorder in the session's Space. */
  storageDir(spaceId: string): string;
  /** Whether a runtime process may be using the session right now. Absent
   *  means "assume yes", so nothing is ever swept. */
  isLive?(sessionId: string): boolean | Promise<boolean>;
  /** Whether Polyth created the session's native history (not an import of a
   *  session someone started outside Polyth). Absent means "no". */
  ownsNative?(projection: SessionProjection): boolean | Promise<boolean>;
  /** Files some process holds open, when the platform can tell (Linux /proc);
   *  such a transcript is never removed. */
  openFiles?(): Promise<ReadonlySet<string> | undefined>;
  /** Called once a Space holds a recorded skeleton, so sweeps can find it. */
  noteSpace?(spaceId: string): void;
  /** Spaces to sweep. */
  spaceIds?(): Promise<readonly string[]>;
  /** Whether the store proves this session was deleted for good (its deletion
   *  tombstone), not merely that no row was found. Absent: nothing is proven. */
  wasDeleted?(sessionId: string): Promise<boolean>;
  /** Every session, for recording transcripts that predate recording. */
  allProjections?(): Promise<readonly SessionProjection[]>;
  policy?(spaceId: string): Promise<NativeHistoryPolicy>;
  now?(): number;
  log?(message: string, error?: unknown): void;
}

/** What one capture did; returned for tests and diagnostics. */
export type NativeSkeletonCapture =
  | { readonly outcome: "skipped"; readonly reason: "disabled" | "no-session" | "private" | "no-native-id" | "no-transcript" | "too-large" | "unchanged" }
  | { readonly outcome: "recorded"; readonly from: number; readonly to: number; readonly refs: number; readonly recordBytes: number; readonly restarted: boolean }
  | { readonly outcome: "failed"; readonly message: string };

export type NativeTranscriptRestore =
  | { readonly outcome: "skipped"; readonly reason: "disabled" | "no-session" | "private" | "no-native-id" | "no-skeleton" | "not-reused" }
  | { readonly outcome: "present" }
  | { readonly outcome: "restored"; readonly bytes: number }
  | { readonly outcome: "unrecoverable"; readonly reason: string }
  | { readonly outcome: "failed"; readonly message: string };

export type NativeSweepSkip = "kept-warm" | "reused" | "recent" | "live" | "imported" | "orphan" | "partial-line" | "unverified" | "failed";

export interface NativeSweepReport {
  spaces: number;
  removed: number;
  freedBytes: number;
  /** Polyth-recorded transcripts still on disk after the sweep. */
  keptBytes: number;
  skipped: Partial<Record<NativeSweepSkip, number>>;
}

export interface NativeBackfillReport {
  sessions: number;
  recorded: number;
  skipped: number;
}

interface Sidecar {
  v: typeof SIDECAR_VERSION;
  harnessId: string;
  nativeSessionId: string;
  path: string;
  /** Native bytes covered so far, and the last frame's span and checksum, to
   *  notice a harness that rewrote its file. */
  to: number;
  lastFrom: number;
  lastSha256: string;
  /** Bytes of valid records in the skeleton file. */
  recordBytes: number;
  /** Canonical seq watermarks: events after `refFloor` are offered as
   *  references, so a line flushed just after one capture still finds the
   *  events of the turn it belongs to in the next. */
  seq: number;
  refFloor: number;
  skipped?: "too-large";
  /** When Polyth removed the native file, and when it last rebuilt it. */
  removedAt?: number;
  restoredAt?: number;
  /** The last `turn/stopped` a capture followed (seq and time), and the native
   *  bytes known to be Polyth's own up to then: that capture's, or a later
   *  one's when the file changed within TURN_FLUSH_GRACE_MS of the stop.
   *  Bytes past `turnTo` came from someone else. */
  turnSeq?: number;
  turnAt?: number;
  turnTo?: number;
  /** This file is never continued again, whatever later turns add: a private
   *  chat's turn left nothing in it, or the harness refused to resume it. */
  gap?: true;
  /** When a new process was last allowed to continue this native session;
   *  the sweep leaves it alone for `minIdleMs` after. */
  resumedAt?: number;
}

interface Identity {
  readonly harnessId: string;
  readonly nativeSessionId: string;
  readonly path: string;
}

export interface NativeSkeletonRecorder {
  /** Queue a capture of the session's current native transcript after one of
   *  Polyth's turns stopped. */
  capture(sessionId: string): Promise<NativeSkeletonCapture>;
  /** Rebuild the session's current native transcript if it is missing. Call
   *  before a harness resumes or reads an existing native session. */
  restore(sessionId: string): Promise<NativeTranscriptRestore>;
  /** Whether a new process of `harnessId` may promise to continue the
   *  session's native session (`verified` endpoint continuity). Call after
   *  `restore`. A session with no native session of that harness yet has
   *  nothing to check. */
  continuity(sessionId: string, harnessId: string): Promise<NativeContinuityVerdict>;
  /** What `continuity` answers for a chat that has a row and no native
   *  session yet: whether whatever its runtime starts is recorded from its
   *  first turn. Asked for a new chat whose row is not written yet. */
  recordsNewChats(): boolean;
  /** The harness refused to resume this native session: end its proof for
   *  good. Rejects when that could not be saved. */
  endProof(sessionId: string, harnessId: string, nativeSessionId: string): Promise<void>;
  /** Remove harness copies each Space's policy allows (only `spaceIds` when
   *  given); sweeps run one after another. */
  sweep(spaceIds?: readonly string[]): Promise<NativeSweepReport>;
  /** Record skeletons of current native transcripts that have none yet (chats
   *  from before recording), one session at a time with a pause between. */
  backfill(options?: { pauseMs?: number; shouldStop?: () => boolean }): Promise<NativeBackfillReport>;
  /** Drop every skeleton of a deleted session. */
  forget(projection: Pick<SessionProjection, "id" | "spaceId">): Promise<void>;
  /** Drop what a deletion left behind (a crash between the two steps, a Space
   *  the chat had moved from). Only sessions `wasDeleted` proves deleted; any
   *  doubt or error keeps the files. Runs even with recording off. */
  dropDeleted(): Promise<{ removed: number; failed: number }>;
  /** Resolves when queued work has finished. */
  idle(): Promise<void>;
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const sidecarKey = (identity: Pick<Identity, "harnessId" | "path">) => sha256(Buffer.from(`${identity.harnessId}\0${identity.path}`)).slice(0, 24);

async function readRange(path: string, from: number, to: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(to - from);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, from + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return read === buffer.length ? buffer : buffer.subarray(0, read);
  } finally {
    await handle.close();
  }
}

const exists = async (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const NEWLINE = 0x0a;
const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether Polyth will never read this native transcript again: an earlier
 *  leg's, or the current leg of a harness Polyth never resumes in a new
 *  process (`generation-only` continuity; such a leg recovers from canonical
 *  history instead). */
function unusedByPolyth(projection: SessionProjection, nativeSessionId: string): boolean {
  const current = projection.runtimeLeg?.nativeSessionId ?? projection.backendSessionId;
  if (nativeSessionId !== current) return true;
  const binding = projection.runtimeBinding;
  return binding?.backendSessionId === nativeSessionId && binding.continuity === "generation-only";
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Session, harness and native ids a skeleton applies to, or why there are none. */
function nativeOf(projection: SessionProjection | undefined):
  | { readonly projection: SessionProjection & { spaceId: string }; readonly harnessId: string; readonly nativeSessionId: string }
  | { readonly reason: "no-session" | "no-native-id" } {
  if (!projection?.spaceId || !SAFE_SESSION_ID.test(projection.id)) return { reason: "no-session" };
  const harnessId = projection.runtimeLeg?.harnessId ?? projection.resolvedHarnessId;
  const nativeSessionId = projection.runtimeLeg?.nativeSessionId ?? projection.backendSessionId;
  if (!harnessId || !nativeSessionId) return { reason: "no-native-id" };
  return { projection: projection as SessionProjection & { spaceId: string }, harnessId, nativeSessionId };
}

export function createNativeSkeletonRecorder(deps: NativeSkeletonRecorderDeps, options: {
  enabled?: () => boolean;
  /** Replaces the cursor file; a test's seam for a locked file. */
  rename?: (from: string, to: string) => Promise<void>;
} = {}): NativeSkeletonRecorder {
  const replaceFile = options.rename ?? rename;
  const enabled = options.enabled ?? (() => process.env.POLYTH_NATIVE_SKELETONS?.trim().toLowerCase() !== "off");
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((text: string, error?: unknown) => console.warn(`[polyth] ${text}`, error ?? ""));
  const sessionDir = (spaceId: string, sessionId: string) => join(deps.storageDir(spaceId), sessionId);

  // One piece of work per session at a time (capture, restore, removal).
  const locks = new Map<string, Promise<unknown>>();
  const withSession = <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
    const next = (locks.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(work);
    const settled = next.catch(() => undefined);
    locks.set(sessionId, settled);
    void settled.then(() => { if (locks.get(sessionId) === settled) locks.delete(sessionId); });
    return next;
  };
  /** Whole JSON lines. A harness may take a file cut inside a line and glue
   *  its next record to the stump. */
  const wholeRecords = (bytes: Buffer): boolean => {
    if (bytes[bytes.length - 1] !== NEWLINE) return false;
    try {
      for (const line of bytes.toString("utf8").split("\n")) if (line) JSON.parse(line);
      return true;
    } catch {
      return false;
    }
  };
  /** Whole lines, every one of them the harness's own bookkeeping. */
  const bookkeepingOnly = (harnessId: string, bytes: Buffer): boolean => {
    if (!deps.bookkeepingLine || bytes.length === 0 || bytes[bytes.length - 1] !== NEWLINE) return false;
    for (const line of bytes.toString("utf8").split("\n")) {
      if (line && !deps.bookkeepingLine(harnessId, line)) return false;
    }
    return true;
  };

  // Captures also queue behind each other across the server.
  let captures: Promise<unknown> = Promise.resolve();
  const queued = new Map<string, Promise<NativeSkeletonCapture>>();
  let sweeps: Promise<unknown> = Promise.resolve();

  async function loadSidecar(file: string, skeleton: string, identity: Identity): Promise<Sidecar> {
    const fresh: Sidecar = { v: SIDECAR_VERSION, ...identity, to: 0, lastFrom: 0, lastSha256: "", recordBytes: 0, seq: 0, refFloor: 0 };
    const saved = await readFile(file, "utf8").then((text) => JSON.parse(text) as Sidecar, () => undefined);
    if (saved?.v === SIDECAR_VERSION && saved.path === identity.path) return saved;
    // No usable sidecar: recover the cursor from the records themselves.
    const records = await readFile(skeleton).catch(() => undefined);
    if (!records) return fresh;
    const { frames, validBytes } = decodeSkeletonRecords(records);
    const last = frames.at(-1);
    return last ? { ...fresh, to: last.to, lastFrom: last.from, lastSha256: last.sha256, recordBytes: validBytes } : fresh;
  }

  async function saveSidecar(file: string, sidecar: Sidecar): Promise<void> {
    const temp = `${file}.${process.pid}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(sidecar), { mode: 0o600 });
      for (let attempt = 0; ; attempt += 1) {
        try {
          await replaceFile(temp, file);
          return;
        } catch (error) {
          const delay = RENAME_RETRY_DELAYS_MS[attempt];
          if (delay === undefined || !RENAME_RETRY_CODES.has((error as { code?: unknown }).code)) throw error;
          await pause(delay);
        }
      }
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Every recorded native transcript of one session, with its sidecar. */
  async function sidecarsOf(dir: string): Promise<Array<{ file: string; skeleton: string; sidecar: Sidecar }>> {
    const names = await readdir(dir).catch(() => [] as string[]);
    const found: Array<{ file: string; skeleton: string; sidecar: Sidecar }> = [];
    for (const name of names) {
      if (!/^[0-9a-f]{24}\.json$/.test(name)) continue;
      const file = join(dir, name);
      const sidecar = await readFile(file, "utf8").then((text) => JSON.parse(text) as Sidecar, () => undefined);
      if (sidecar?.v !== SIDECAR_VERSION || typeof sidecar.path !== "string") continue;
      found.push({ file, skeleton: join(dir, name.replace(/\.json$/, ".skel")), sidecar });
    }
    return found;
  }

  async function referenceEvents(sessionId: string, afterSeq: number, keep?: ReadonlySet<number>): Promise<{ events: SessionEvent[]; seq: number }> {
    const events: SessionEvent[] = [];
    let cursor = afterSeq;
    let seq = afterSeq;
    for (;;) {
      const page = await deps.events(sessionId, SKELETON_REF_EVENT_TYPES, cursor, EVENT_PAGE);
      for (const event of page) if (!keep || keep.has(event.seq)) events.push(event);
      if (page.length > 0) seq = page[page.length - 1]!.seq;
      if (page.length < EVENT_PAGE) break;
      cursor = page[page.length - 1]!.seq;
    }
    return { events, seq };
  }

  /** Native bytes the frames stand for, or undefined when they do not verify. */
  async function rebuild(sessionId: string, frames: readonly SkeletonFrame[]): Promise<Buffer | undefined> {
    const needed = new Set<number>();
    for (const frame of frames) {
      for (const line of frame.lines) {
        if (typeof line === "string") continue;
        for (const part of line) {
          if (typeof part === "object" && "ref" in part) {
            const seq = Number.parseInt(part.ref, 10);
            if (Number.isSafeInteger(seq)) needed.add(seq);
          }
        }
      }
    }
    const { events } = needed.size > 0 ? await referenceEvents(sessionId, 0, needed) : { events: [] };
    const bySeq = new Map(events.map((event) => [event.seq, event.data]));
    return rebuildNativeFile(frames, (key) => resolveSkeletonRef(key, (seq) => bySeq.get(seq)));
  }

  /** The newest `turn/stopped` after `afterSeq`, if any. */
  async function lastTurnStop(sessionId: string, afterSeq: number): Promise<{ seq: number; at: number } | undefined> {
    let last: SessionEvent | undefined;
    for (let cursor = afterSeq; ;) {
      const page = await deps.events(sessionId, ["turn/stopped"], cursor, EVENT_PAGE);
      if (page.length > 0) {
        last = page[page.length - 1]!;
        cursor = last.seq;
      }
      if (page.length < EVENT_PAGE) break;
    }
    return last ? { seq: last.seq, at: last.time } : undefined;
  }

  /** Brings one transcript's skeleton up to the file's last complete line.
   *  `afterTurn`: the capture follows one of Polyth's turn stops, so what it
   *  reads is Polyth's own. */
  async function captureFile(projection: SessionProjection & { spaceId: string }, identity: Identity, afterTurn = false): Promise<NativeSkeletonCapture> {
    const info = await stat(identity.path).catch(() => undefined);
    if (!info) return { outcome: "skipped", reason: "no-transcript" };
    const size = info.size;
    const dir = sessionDir(projection.spaceId, projection.id);
    const key = sidecarKey(identity);
    const skeleton = join(dir, `${key}.skel`);
    const sidecarFile = join(dir, `${key}.json`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let sidecar = await loadSidecar(sidecarFile, skeleton, identity);
    if (sidecar.skipped) return { outcome: "skipped", reason: "too-large" };
    const stop = afterTurn ? await lastTurnStop(projection.id, sidecar.turnSeq ?? 0) : undefined;
    // Bytes this capture reads are Polyth's own after a turn stop, when the
    // harness wrote them within the grace of the last recorded stop, or when
    // they only add the harness's bookkeeping to bytes that were all Polyth's.
    const fullyOwned = sidecar.to > 0 && sidecar.turnTo === sidecar.to;
    let owned = stop !== undefined
      || (sidecar.turnAt !== undefined && info.mtimeMs <= sidecar.turnAt + TURN_FLUSH_GRACE_MS);
    const attribution = (to: number): Partial<Sidecar> => ({
      ...(stop ? { turnSeq: stop.seq, turnAt: stop.at } : {}),
      ...(owned ? { turnTo: to } : {}),
    });

    // A harness that rewrote or shortened its file (a rewind, a compaction)
    // invalidates the frames so far: start this skeleton over.
    let restarted = false;
    const rewritten = size < sidecar.to
      || (sidecar.to > 0 && sha256(await readRange(identity.path, sidecar.lastFrom, sidecar.to)) !== sidecar.lastSha256);
    if (rewritten) {
      sidecar = { ...sidecar, to: 0, lastFrom: 0, lastSha256: "", recordBytes: 0, seq: 0, refFloor: 0, turnTo: 0 };
      restarted = true;
    }
    if (size - sidecar.to > MAX_SKELETON_CAPTURE_BYTES) {
      await saveSidecar(sidecarFile, { ...sidecar, skipped: "too-large" });
      await rm(skeleton, { force: true });
      return { outcome: "skipped", reason: "too-large" };
    }
    const tail = size > sidecar.to ? await readRange(identity.path, sidecar.to, size) : Buffer.alloc(0);
    const end = completeLinesEnd(tail);
    if (end === 0) {
      // A turn that wrote nothing new still moves the recorded stop. In a
      // private chat it also ends the file's proof: with a full disk the
      // harness goes on without saving, and nothing else holds that turn.
      if (stop && !restarted) await saveSidecar(sidecarFile, { ...sidecar, ...attribution(sidecar.to), ...(projection.privateSession && tail.length === 0 ? { gap: true as const } : {}) });
      return { outcome: "skipped", reason: "unchanged" };
    }
    const chunk = tail.subarray(0, end);
    if (!owned && !restarted && fullyOwned) owned = bookkeepingOnly(identity.harnessId, chunk);

    const { events, seq } = await referenceEvents(projection.id, sidecar.refFloor);
    const index = createSkeletonRefIndex(skeletonRefSources(events));

    // Append exactly at the end of the valid records; a torn record a crash
    // left behind is cut off first.
    const onDisk = (await stat(skeleton).catch(() => undefined))?.size ?? 0;
    if (onDisk !== sidecar.recordBytes) {
      if (sidecar.recordBytes === 0) await rm(skeleton, { force: true });
      else await truncate(skeleton, sidecar.recordBytes);
    }
    const from = sidecar.to;
    let current = sidecar;
    let refs = 0;
    let recordBytes = 0;
    for (let offset = 0; offset < chunk.length;) {
      // Whole lines, about MAX_SKELETON_FRAME_BYTES each (one longer line
      // makes its own frame).
      let stop = Math.min(chunk.length, offset + MAX_SKELETON_FRAME_BYTES);
      if (stop < chunk.length) {
        const newline = chunk.lastIndexOf(0x0a, stop - 1);
        stop = newline >= offset ? newline + 1 : chunk.indexOf(0x0a, stop) + 1;
      }
      const { frame, stats } = encodeSkeletonFrame(chunk.subarray(offset, stop), current.to, index);
      const record = encodeSkeletonRecord(frame);
      const handle = await open(skeleton, "a", 0o600);
      try {
        await handle.write(record);
      } finally {
        await handle.close();
      }
      current = { ...current, to: frame.to, lastFrom: frame.from, lastSha256: frame.sha256, recordBytes: current.recordBytes + record.length };
      await saveSidecar(sidecarFile, current);
      refs += stats.refs;
      recordBytes += record.length;
      offset = stop;
      if (offset < chunk.length) await nextTick();
    }
    await saveSidecar(sidecarFile, { ...current, refFloor: sidecar.seq, seq: Math.max(seq, sidecar.seq), ...attribution(current.to) });
    deps.noteSpace?.(projection.spaceId);
    return { outcome: "recorded", from, to: current.to, refs, recordBytes, restarted };
  }

  async function runCapture(sessionId: string): Promise<NativeSkeletonCapture> {
    if (!enabled()) return { outcome: "skipped", reason: "disabled" };
    const native = nativeOf(await deps.projection(sessionId));
    if ("reason" in native) return { outcome: "skipped", reason: native.reason };
    const path = await deps.transcriptPath(native.harnessId, native.nativeSessionId, native.projection);
    if (!path) return { outcome: "skipped", reason: native.projection.privateSession ? "private" : "no-transcript" };
    return captureFile(native.projection, { harnessId: native.harnessId, nativeSessionId: native.nativeSessionId, path }, true);
  }

  async function runRestore(sessionId: string): Promise<NativeTranscriptRestore> {
    if (!enabled()) return { outcome: "skipped", reason: "disabled" };
    const native = nativeOf(await deps.projection(sessionId));
    if ("reason" in native) return { outcome: "skipped", reason: native.reason };
    const dir = sessionDir(native.projection.spaceId, native.projection.id);
    const entry = (await sidecarsOf(dir)).find(({ sidecar }) => sidecar.harnessId === native.harnessId && sidecar.nativeSessionId === native.nativeSessionId && !sidecar.skipped);
    if (!entry || entry.sidecar.to === 0) return { outcome: "skipped", reason: "no-skeleton" };
    const { path } = entry.sidecar;
    if (!isAbsolute(path) || !path.endsWith(".jsonl") || path.includes("\0")) return { outcome: "unrecoverable", reason: "invalid path" };
    if (await exists(path)) return { outcome: "present" };
    if (native.projection.privateSession) {
      // Only what the sweep removed comes back; a private file somebody else
      // deleted stays deleted, and the chat is retold.
      if (entry.sidecar.removedAt === undefined || entry.sidecar.gap) return { outcome: "skipped", reason: "private" };
      // Never outside the folder that goes with the chat.
      if (deps.privatePath?.(native.projection, native.harnessId, native.nativeSessionId) !== path) return { outcome: "unrecoverable", reason: "invalid path" };
    }
    // Polyth would not read it: the next runtime starts a new native session.
    if (unusedByPolyth(native.projection, native.nativeSessionId)) return { outcome: "skipped", reason: "not-reused" };
    // Whoever removed it (a sweep, the harness's own cleanup such as Claude
    // Code's 30-day limit, a person), a Polyth chat resumes with its full
    // native history.
    const records = await readFile(entry.skeleton).catch(() => undefined);
    if (!records) return { outcome: "unrecoverable", reason: "skeleton missing" };
    const { frames } = decodeSkeletonRecords(records);
    if (frames.at(-1)?.to !== entry.sidecar.to) return { outcome: "unrecoverable", reason: "skeleton incomplete" };
    const bytes = await rebuild(native.projection.id, frames);
    if (!bytes) return { outcome: "unrecoverable", reason: "rebuild did not verify" };
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.polyth-restore-${process.pid}.tmp`;
    await writeFile(temp, bytes, { mode: 0o600 });
    // The harness may have started a new file in between; never replace it.
    if (await exists(path)) {
      await rm(temp, { force: true });
      return { outcome: "present" };
    }
    await rename(temp, path);
    const { removedAt: _removed, ...kept } = entry.sidecar;
    await saveSidecar(entry.file, { ...kept, restoredAt: now() });
    return { outcome: "restored", bytes: bytes.length };
  }

  async function runContinuity(sessionId: string, harnessId: string): Promise<NativeContinuityVerdict> {
    const refuse = (reason: NativeContinuityRefusal, detail?: string): NativeContinuityVerdict =>
      ({ verified: false, reason, ...(detail ? { detail } : {}) });
    if (!enabled() || !deps.eventsAfter) return refuse("disabled");
    const projection = await deps.projection(sessionId);
    const native = nativeOf(projection);
    if ("reason" in native) {
      // Nothing to continue yet: whatever the runtime starts is recorded from
      // its first turn.
      if (native.reason === "no-native-id" && projection && !projection.backendSessionId) return { verified: true };
      return refuse(native.reason === "no-native-id" ? "leg-mismatch" : native.reason);
    }
    // Another harness's runtime never continues this native session (its
    // authority differs); it starts one of its own.
    if (native.harnessId !== harnessId) return { verified: true };
    const binding = native.projection.runtimeBinding;
    if (native.nativeSessionId !== native.projection.backendSessionId) return refuse("leg-mismatch");
    // The native conversation went with its process: Polyth never had the file.
    if (native.projection.privateSession && !await deps.transcriptPath(harnessId, native.nativeSessionId, native.projection)) return refuse("private");
    // canRebindPersistedSession refuses such a binding across processes anyway.
    if (binding?.continuity !== "verified" || binding.backendSessionId !== native.nativeSessionId) return refuse("binding-generation-only");

    const entry = (await sidecarsOf(sessionDir(native.projection.spaceId, native.projection.id)))
      .find(({ sidecar }) => sidecar.harnessId === harnessId && sidecar.nativeSessionId === native.nativeSessionId && !sidecar.skipped);
    if (!entry || entry.sidecar.to === 0) return refuse("no-skeleton");
    const { sidecar } = entry;
    // Bytes nobody can vouch for (a terminal `--resume`, a capture long after
    // the last turn) end the native session's run in Polyth.
    if (sidecar.gap || sidecar.turnSeq === undefined || sidecar.turnTo !== sidecar.to) return refuse("unattributed-bytes");
    const info = await stat(sidecar.path).catch(() => undefined);
    if (!info?.isFile() || info.size < sidecar.to) return refuse("transcript-changed", "size");
    // What the harness wrote since must be a late flush of that turn (all of
    // it within the grace of the stop) or only its own bookkeeping, typically
    // written when its process ended.
    if (info.size > sidecar.to) {
      const added = await readRange(sidecar.path, sidecar.to, info.size);
      const flushed = sidecar.turnAt !== undefined && info.mtimeMs <= sidecar.turnAt + TURN_FLUSH_GRACE_MS;
      if (!(flushed ? wholeRecords(added) : bookkeepingOnly(harnessId, added))) return refuse("transcript-changed", "size");
    }

    // Since that turn stopped: no other turn (one cut by a crash included, so
    // nothing with an unknown outcome is replayed), rewind, edit, compaction,
    // reset or switch the file would lack.
    const after = await deps.eventsAfter(sessionId, sidecar.turnSeq, MAX_CONTINUITY_EVENTS + 1);
    if (after.length > MAX_CONTINUITY_EVENTS) return refuse("history-changed", "too many events");
    const changed = after.find((event) => !continuityNeutral(event, harnessId));
    if (changed) return refuse("history-changed", changed.type);

    // Every byte still matches the checksum recorded for it.
    const records = await readFile(entry.skeleton).catch(() => undefined);
    let offset = 0;
    for (const frame of records ? decodeSkeletonRecords(records).frames : []) {
      if (frame.from !== offset || frame.to < frame.from) return refuse("transcript-changed", "frames");
      if (sha256(await readRange(sidecar.path, frame.from, frame.to)) !== frame.sha256) return refuse("transcript-changed", "bytes");
      offset = frame.to;
      await nextTick();
    }
    if (offset !== sidecar.to) return refuse("transcript-changed", "coverage");
    await saveSidecar(entry.file, { ...sidecar, resumedAt: now() });
    return { verified: true };
  }

  async function removeOne(spaceId: string, sessionId: string, entry: { file: string; skeleton: string; sidecar: Sidecar }, minIdleMs: number, openPaths: () => Promise<ReadonlySet<string> | undefined>, onlyUnused: boolean): Promise<{ freed: number } | { skip: NativeSweepSkip }> {
    const projection = await deps.projection(sessionId);
    if (!projection || projection.spaceId !== spaceId) return { skip: "orphan" };
    if (!(await deps.ownsNative?.(projection))) return { skip: "imported" };
    if (!unusedByPolyth(projection, entry.sidecar.nativeSessionId)) {
      if (onlyUnused) return { skip: "reused" };
      // A private file goes only if a restore would put it back.
      if (projection.privateSession && deps.privatePath?.(projection, entry.sidecar.harnessId, entry.sidecar.nativeSessionId) !== entry.sidecar.path) return { skip: "unverified" };
    }
    // A runtime was just allowed to continue it and may not hold it open yet.
    if (entry.sidecar.resumedAt !== undefined && now() - entry.sidecar.resumedAt < minIdleMs) return { skip: "recent" };
    const isLive = deps.isLive;
    if (!isLive || await isLive(sessionId) || (await openPaths())?.has(entry.sidecar.path)) return { skip: "live" };
    const before = await stat(entry.sidecar.path).catch(() => undefined);
    if (!before) return { freed: 0 };
    if (now() - before.mtimeMs < minIdleMs) return { skip: "recent" };
    const identity: Identity = { harnessId: entry.sidecar.harnessId, nativeSessionId: entry.sidecar.nativeSessionId, path: entry.sidecar.path };
    await captureFile(projection as SessionProjection & { spaceId: string }, identity);
    const sidecar = (await sidecarsOf(sessionDir(spaceId, sessionId))).find((item) => item.file === entry.file)?.sidecar;
    if (!sidecar || sidecar.skipped || sidecar.to !== before.size) return { skip: "partial-line" };
    // Prove the rebuild before the only other copy goes.
    const records = await readFile(entry.skeleton).catch(() => undefined);
    const rebuilt = records ? await rebuild(sessionId, decodeSkeletonRecords(records).frames) : undefined;
    const original = await readFile(entry.sidecar.path).catch(() => undefined);
    if (!rebuilt || !original || !rebuilt.equals(original)) return { skip: "unverified" };
    const after = await stat(entry.sidecar.path).catch(() => undefined);
    if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return { skip: "recent" };
    if (await isLive(sessionId)) return { skip: "live" };
    // Mark first: a crash in between leaves a file that is still present
    // (restore answers "present"), never a removed one restore refuses.
    await saveSidecar(entry.file, { ...sidecar, removedAt: now() });
    await unlink(entry.sidecar.path);
    return { freed: before.size };
  }

  async function runBackfill(pauseMs: number, shouldStop: () => boolean): Promise<NativeBackfillReport> {
    const report: NativeBackfillReport = { sessions: 0, recorded: 0, skipped: 0 };
    if (!enabled() || !deps.allProjections) return report;
    for (const projection of await deps.allProjections()) {
      if (shouldStop()) break;
      const native = nativeOf(projection);
      if ("reason" in native || native.projection.privateSession) continue;
      report.sessions += 1;
      const recorded = await withSession(projection.id, async () => {
        const path = await deps.transcriptPath(native.harnessId, native.nativeSessionId, native.projection);
        if (!path) return false;
        const known = await sidecarsOf(sessionDir(native.projection.spaceId, native.projection.id));
        if (known.some(({ sidecar }) => sidecar.harnessId === native.harnessId && sidecar.path === path)) return false;
        return (await captureFile(native.projection, { harnessId: native.harnessId, nativeSessionId: native.nativeSessionId, path })).outcome === "recorded";
      }).catch((error: unknown) => {
        log(`native skeleton backfill failed for ${projection.id}`, error);
        return false;
      });
      if (recorded) report.recorded += 1;
      else report.skipped += 1;
      if (pauseMs > 0) await pause(pauseMs);
    }
    return report;
  }

  /** Whether this is the file a private chat may continue. */
  async function currentPrivate(sessionId: string, nativeSessionId: string): Promise<boolean> {
    const projection = await deps.projection(sessionId).catch(() => undefined);
    return projection?.privateSession === true && !unusedByPolyth(projection, nativeSessionId);
  }

  async function runSweep(only?: readonly string[]): Promise<NativeSweepReport> {
    const report: NativeSweepReport = { spaces: 0, removed: 0, freedBytes: 0, keptBytes: 0, skipped: {} };
    if (!enabled() || !deps.policy || (!only && !deps.spaceIds)) return report;
    const skip = (reason: NativeSweepSkip) => { report.skipped[reason] = (report.skipped[reason] ?? 0) + 1; };
    // Read once per sweep, and only when something is about to be removed.
    let scanned: Promise<ReadonlySet<string> | undefined> | undefined;
    const openPaths = () => scanned ??= deps.openFiles ? deps.openFiles().catch(() => undefined) : Promise.resolve(undefined);
    for (const spaceId of only ?? await deps.spaceIds!()) {
      report.spaces += 1;
      let policy: NativeHistoryPolicy;
      let root: string;
      try {
        policy = await deps.policy(spaceId);
        root = deps.storageDir(spaceId);
      } catch (error) {
        log(`native transcript sweep skipped Space ${spaceId}`, error);
        continue;
      }
      const present: Array<{ sessionId: string; entry: { file: string; skeleton: string; sidecar: Sidecar }; size: number; mtimeMs: number }> = [];
      for (const sessionId of await readdir(root).catch(() => [] as string[])) {
        if (!SAFE_SESSION_ID.test(sessionId)) continue;
        for (const entry of await sidecarsOf(join(root, sessionId))) {
          const info = await stat(entry.sidecar.path).catch(() => undefined);
          if (info?.isFile()) present.push({ sessionId, entry, size: info.size, mtimeMs: info.mtimeMs });
        }
      }
      present.sort((a, b) => b.mtimeMs - a.mtimeMs);
      let warm = 0;
      for (const item of present) {
        // In `auto` the budget is for private chats' current files alone; what
        // else it removes is never read again.
        const budgeted = policy.mode === "polyth"
          || (policy.mode === "auto" && !policy.keepPrivate && await currentPrivate(item.sessionId, item.entry.sidecar.nativeSessionId));
        const keepWarm = budgeted && warm + item.size <= policy.warmBytes;
        if (policy.mode === "both" || keepWarm) {
          warm += item.size;
          report.keptBytes += item.size;
          if (keepWarm) skip("kept-warm");
          continue;
        }
        try {
          const outcome = await withSession(item.sessionId, () => removeOne(spaceId, item.sessionId, item.entry, policy.minIdleMs, openPaths, !budgeted));
          if ("freed" in outcome) {
            report.removed += outcome.freed > 0 ? 1 : 0;
            report.freedBytes += outcome.freed;
          } else {
            skip(outcome.skip);
            report.keptBytes += item.size;
          }
        } catch (error) {
          log(`native transcript sweep failed for ${item.sessionId}`, error);
          skip("failed");
          report.keptBytes += item.size;
        }
      }
    }
    return report;
  }

  async function runDropDeleted(): Promise<{ removed: number; failed: number }> {
    const report = { removed: 0, failed: 0 };
    if (!deps.wasDeleted || !deps.spaceIds) return report;
    for (const spaceId of await deps.spaceIds()) {
      let root: string;
      try { root = deps.storageDir(spaceId); } catch { continue; } // not a Space this server can open now
      for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || !SAFE_SESSION_ID.test(entry.name)) continue;
        try {
          await withSession(entry.name, async () => {
            if (!(await deps.wasDeleted!(entry.name))) return;
            await rm(join(root, entry.name), { recursive: true, force: true });
            report.removed += 1;
          });
        } catch {
          report.failed += 1;
        }
      }
    }
    return report;
  }

  return {
    capture(sessionId) {
      const pending = queued.get(sessionId);
      if (pending) return pending;
      const next = captures.then(() => {
        queued.delete(sessionId);
        return withSession(sessionId, () => runCapture(sessionId));
      }).catch((error: unknown) => {
        log(`native skeleton capture failed for ${sessionId}`, error);
        return { outcome: "failed", message: message(error) } as const;
      });
      queued.set(sessionId, next);
      captures = next;
      return next;
    },
    restore(sessionId) {
      return withSession(sessionId, () => runRestore(sessionId)).catch((error: unknown) => {
        log(`native transcript restore failed for ${sessionId}`, error);
        return { outcome: "failed", message: message(error) } as const;
      });
    },
    recordsNewChats: () => enabled() && Boolean(deps.eventsAfter),
    continuity(sessionId, harnessId) {
      return withSession(sessionId, () => runContinuity(sessionId, harnessId)).catch((error: unknown) => {
        log(`native continuity check failed for ${sessionId}`, error);
        return { verified: false, reason: "failed", detail: message(error) } as const;
      });
    },
    endProof(sessionId, harnessId, nativeSessionId) {
      return withSession(sessionId, async () => {
        const projection = await deps.projection(sessionId);
        if (!projection?.spaceId || !SAFE_SESSION_ID.test(sessionId)) return;
        for (const { file, sidecar } of await sidecarsOf(sessionDir(projection.spaceId, sessionId))) {
          if (sidecar.harnessId === harnessId && sidecar.nativeSessionId === nativeSessionId) await saveSidecar(file, { ...sidecar, gap: true });
        }
      });
    },
    sweep(spaceIds) {
      const next = sweeps.catch(() => undefined).then(() => runSweep(spaceIds));
      sweeps = next;
      return next;
    },
    backfill(options = {}) {
      return runBackfill(options.pauseMs ?? 0, options.shouldStop ?? (() => false));
    },
    async forget(projection) {
      if (!projection.spaceId || !SAFE_SESSION_ID.test(projection.id)) return;
      const dir = sessionDir(projection.spaceId, projection.id);
      // After work already queued for the session, so it cannot recreate the folder.
      await withSession(projection.id, async () => {
        if (await exists(dir)) await rm(dir, { recursive: true, force: true });
      });
    },
    dropDeleted() {
      const next = sweeps.catch(() => undefined).then(runDropDeleted);
      sweeps = next;
      return next;
    },
    async idle() {
      await captures.catch(() => undefined);
      await sweeps.catch(() => undefined);
      await Promise.all([...locks.values()]);
    },
  };
}

/** Paths of regular files any readable process holds open (Linux `/proc`);
 *  undefined where the platform has no `/proc`. Bounded: other users'
 *  processes are unreadable and simply skipped. */
export async function openFilePaths(): Promise<ReadonlySet<string> | undefined> {
  const pids = await readdir("/proc").catch(() => undefined);
  if (!pids) return undefined;
  const paths = new Set<string>();
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
    for (const fd of fds) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => undefined);
      if (target?.startsWith("/")) paths.add(target.replace(/ \(deleted\)$/, ""));
    }
  }
  return paths;
}

/** A Space's history policy from `harnesses/history.json`; anything missing
 *  or invalid takes the default (`auto`). A file that is there but cannot be
 *  read, or holds an invalid value, also sets `keepPrivate`. */
export async function readNativeHistoryPolicy(file: string): Promise<NativeHistoryPolicy> {
  let understood = true;
  const raw = await readFile(file, "utf8").then((text) => {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  }).catch((error: unknown): Record<string, unknown> => {
    understood = (error as { code?: unknown }).code === "ENOENT";
    return {};
  });
  const count = (value: unknown, floor: number, fallback: number) => {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= floor) return value;
    if (value !== undefined) understood = false;
    return fallback;
  };
  const mode = raw.mode === "polyth" || raw.mode === "both" ? raw.mode : "auto";
  if (raw.mode !== undefined && raw.mode !== mode) understood = false;
  const warmBytes = count(raw.warmBytes, 0, DEFAULT_NATIVE_HISTORY_POLICY.warmBytes);
  const minIdleMs = count(raw.minIdleMs, 5 * 60 * 1000, DEFAULT_NATIVE_HISTORY_POLICY.minIdleMs);
  return { mode, warmBytes, minIdleMs, ...(mode === "auto" && !understood ? { keepPrivate: true as const } : {}) };
}
