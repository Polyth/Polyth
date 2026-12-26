// Idempotent HTTP session creation. A phone on a flaky Polyth Link can lose the
// create response after the server already created the session; without a key
// the client cannot tell "never arrived" from "created", and a resend would
// duplicate the chat. The client sends a random `clientOperationId` per user
// intent; the server derives the canonical session id from it, so a retry with
// the same key resolves to the same session instead of a second one.
//
// The derived id is a one-way digest of (purpose, account, Space, key): the
// client chooses no session id and cannot alias or probe another account's or
// Space's sessions. Dedupe is by key, never a blind replay of an uncertain call.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionProjection, SessionRef, SessionService, StartSessionResult } from "@polyth/contracts";
import { sessionIdForCreateOperation } from "@polyth/session/create-operation";

export { sessionIdForCreateOperation };

/**
 * A chat that took the id reserved for a process kept ready
 * (docs/architecture/multi-harness.md#a-process-kept-ready) does not live
 * under its key's derived id. The key then means the reserved id: recorded
 * durably before the row is written, read inside the same per-key lock, and
 * dropped once no session exists under it. Both ids are opaque (a digest and
 * a random id); nothing here names a person, a Space or a key.
 */
export interface SessionCreateAliases {
  resolve(derivedId: string): string | undefined;
  record(derivedId: string, sessionId: string): void;
  forget(derivedId: string): void;
}

/** Newest entries kept. Past it, a resend of a very old key no longer finds
 *  the chat it made; resends follow their original within minutes. */
const MAX_CREATE_ALIASES = 10_000;

export function createSessionCreateAliases(file: string, limit = MAX_CREATE_ALIASES): SessionCreateAliases {
  let entries: Map<string, string> | undefined;
  const load = (): Map<string, string> => {
    if (entries) return entries;
    entries = new Map();
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "string") entries.set(row[0], row[1]);
        }
      }
    } catch { /* none yet */ }
    return entries;
  };
  const save = (map: Map<string, string>): void => {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify([...map]), { mode: 0o600 });
    renameSync(temp, file);
  };
  return {
    resolve: (derivedId) => load().get(derivedId),
    record(derivedId, sessionId) {
      const map = load();
      map.delete(derivedId);
      map.set(derivedId, sessionId);
      while (map.size > limit) map.delete(map.keys().next().value!);
      // Throws when it cannot be written: the chat then keeps its derived id.
      save(map);
    },
    forget(derivedId) {
      const map = load();
      if (map.delete(derivedId)) {
        try { save(map); } catch { /* resolved again, and found absent again */ }
      }
    },
  };
}

/** The id a key's chat lives under now: its alias while a session exists
 *  there, else the derived id. Call inside the key's lock. */
async function currentId(
  sessions: Pick<SessionService, "snapshot">,
  derivedId: string,
  aliases: SessionCreateAliases | undefined,
): Promise<{ id: string; prior: SessionProjection | undefined }> {
  const alias = aliases?.resolve(derivedId);
  if (alias) {
    const prior = await existing(sessions, alias);
    if (prior) return { id: alias, prior };
    // The reserved id never became a chat, or that chat was deleted.
    aliases!.forget(derivedId);
  }
  return { id: derivedId, prior: await existing(sessions, derivedId) };
}

/** What a client learns about one create intent. `absent` means no session was
 *  created under the key yet (the request may still be in flight); resending
 *  the same key is safe either way. */
interface SessionCreateOperationStatus {
  state: "absent" | "created" | "failed";
  sessionId?: string;
}

// Serialize every request for one derived id, so a retry that overtakes the
// still-running original waits for it and then observes its result.
const chains = new Map<string, Promise<void>>();
async function withCreateLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const previous = chains.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveCurrent) => { release = resolveCurrent; });
  chains.set(sessionId, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (chains.get(sessionId) === current) chains.delete(sessionId);
  }
}

async function existing(sessions: Pick<SessionService, "snapshot">, sessionId: string): Promise<SessionProjection | undefined> {
  try {
    return await sessions.snapshot(sessionId);
  } catch (error) {
    if ((error as { code?: unknown })?.code === "not-found") return undefined;
    throw error;
  }
}

function statusOf(projection: SessionProjection | undefined): SessionCreateOperationStatus {
  if (!projection) return { state: "absent" };
  return { state: projection.status === "failed" ? "failed" : "created", sessionId: projection.id };
}

export async function sessionCreateOperationStatus(
  sessions: Pick<SessionService, "snapshot">,
  sessionId: string,
  aliases?: SessionCreateAliases,
): Promise<SessionCreateOperationStatus> {
  const alias = aliases?.resolve(sessionId);
  return statusOf((alias ? await existing(sessions, alias) : undefined) ?? await existing(sessions, sessionId));
}

/** Create once per key. A repeat returns the session the first request made;
 *  a repeat of a create that failed reports that failure as settled. */
export async function createSessionOnce(
  sessions: Pick<SessionService, "snapshot">,
  sessionId: string,
  projectId: string,
  create: (sessionId: string) => Promise<SessionRef>,
  aliases?: SessionCreateAliases,
): Promise<{ ref: SessionRef; created: boolean }> {
  return withCreateLock(sessionId, async () => {
    const { id, prior } = await currentId(sessions, sessionId, aliases);
    if (!prior) return { ref: await create(id), created: true };
    if (prior.projectId !== projectId) {
      throw Object.assign(new Error("clientOperationId was already used for another session"), { code: "conflict" });
    }
    if (prior.status === "failed") {
      throw Object.assign(new Error("session creation failed"), {
        code: "session-create-failed",
        status: 409,
        mutationOutcome: "rejected",
        sessionId: prior.id,
      });
    }
    return { ref: { id: prior.id }, created: false };
  });
}

/** Start once per key. Unlike a create, a resend does not stop at the existing
 *  row: it reaches `start`'s own idempotent path, which queues the first turn
 *  at most once and returns the same result. */
export async function startSessionOnce(
  sessions: Pick<SessionService, "snapshot">,
  sessionId: string,
  projectId: string,
  start: (sessionId: string) => Promise<StartSessionResult>,
  aliases?: SessionCreateAliases,
): Promise<{ result: StartSessionResult; created: boolean }> {
  return withCreateLock(sessionId, async () => {
    const { id, prior } = await currentId(sessions, sessionId, aliases);
    if (prior && prior.projectId !== projectId) {
      throw Object.assign(new Error("clientOperationId was already used for another session"), { code: "conflict" });
    }
    return { result: await start(id), created: !prior };
  });
}
