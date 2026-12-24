// The native history of private chats, kept by Polyth: one folder per chat and
// harness in the chat's Space (docs/architecture/multi-harness.md#private-sessions).
//   <space>/packages/harness-runtime/native-private/<sessionId>/<harnessId>/
//     <nativeSessionId>.jsonl   the conversation, written by the harness itself
//     <nativeSessionId>/        what the harness left elsewhere for it
// The provider owns the format; this file owns where it is and when it goes.
import type { HarnessProvider, SessionProjection } from "@polyth/contracts";
import { chmod, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_HARNESS_ID = /^[a-z][a-z0-9-]{0,127}$/;
const SAFE_NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

export interface PrivateHistoryDeps {
  /** The folder of this kind in one Space; throws for a Space that is not open. */
  storageDir(spaceId: string): string;
  spaceIds(): Promise<readonly string[]>;
  noteSpace(spaceId: string): void;
  provider(harnessId: string): Pick<HarnessProvider, "privateHistory"> | undefined;
  isLive(sessionId: string): boolean | Promise<boolean>;
  /** The store proves the chat was deleted for good (its tombstone). */
  wasDeleted(sessionId: string): Promise<boolean>;
  log?(message: string, error?: unknown): void;
}

export interface PrivateHistory {
  /** The folder a runtime of this chat writes to, created 0700. */
  open(spaceId: string, sessionId: string, harnessId: string): Promise<string | undefined>;
  /** Where the kept file of one native session belongs, there or not. */
  path(projection: Pick<SessionProjection, "id" | "spaceId">, harnessId: string, nativeSessionId: string): string | undefined;
  /** The kept file of one native session, if Polyth has it. */
  file(projection: Pick<SessionProjection, "id" | "spaceId">, harnessId: string, nativeSessionId: string): Promise<string | undefined>;
  /** Remove everything of a deleted chat, also what its harness left elsewhere. */
  forget(projection: Pick<SessionProjection, "id" | "spaceId">): Promise<void>;
  /** After a crash: take in what a harness left elsewhere, for chats no
   *  process of this server has opened yet. */
  settle(): Promise<void>;
  /** Remove what a deletion left; only chats the store proves deleted. */
  dropDeleted(): Promise<{ removed: number; failed: number }>;
}

export function createPrivateHistory(deps: PrivateHistoryDeps): PrivateHistory {
  // The message of a file error names a path, so only its code is logged.
  const log = deps.log ?? ((text: string, error?: unknown) => console.warn(`[polyth] ${text}`, (error as { code?: unknown } | undefined)?.code ?? ""));
  /** Chats this server opened: their files belong to a process from then on. */
  const opened = new Set<string>();
  let settling: Promise<unknown> = Promise.resolve();

  const folders = async (dir: string): Promise<string[]> =>
    (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const harnessDirs = async (chat: string) =>
    (await folders(chat)).filter((id) => SAFE_HARNESS_ID.test(id)).map((harnessId) => ({ harnessId, dir: join(chat, harnessId) }));

  /** What the harness left elsewhere goes first: these folders name it. A
   *  failure keeps them, and the tombstone brings the next attempt. */
  const removeChat = async (chat: string): Promise<void> => {
    for (const { harnessId, dir } of await harnessDirs(chat)) await deps.provider(harnessId)?.privateHistory?.forget([dir]);
    await rm(chat, { recursive: true, force: true });
  };

  async function* chats(): AsyncGenerator<{ sessionId: string; chat: string }> {
    for (const spaceId of await deps.spaceIds()) {
      let root: string;
      try { root = deps.storageDir(spaceId); } catch { continue; }
      for (const sessionId of await folders(root)) if (SAFE_SESSION_ID.test(sessionId)) yield { sessionId, chat: join(root, sessionId) };
    }
  }

  const path: PrivateHistory["path"] = (projection, harnessId, nativeSessionId) =>
    projection.spaceId && SAFE_SESSION_ID.test(projection.id) && SAFE_HARNESS_ID.test(harnessId) && SAFE_NATIVE_ID.test(nativeSessionId)
      ? join(deps.storageDir(projection.spaceId), projection.id, harnessId, `${nativeSessionId}.jsonl`)
      : undefined;

  return {
    path,
    async open(spaceId, sessionId, harnessId) {
      if (!SAFE_SESSION_ID.test(sessionId) || !SAFE_HARNESS_ID.test(harnessId)) return undefined;
      opened.add(sessionId);
      await settling;
      try {
        const chat = join(deps.storageDir(spaceId), sessionId);
        const dir = join(chat, harnessId);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await chmod(chat, 0o700);
        await chmod(dir, 0o700);
        deps.noteSpace(spaceId);
        return dir;
      } catch (error) {
        log(`no private history folder for ${sessionId}`, error);
        return undefined;
      }
    },
    async file(projection, harnessId, nativeSessionId) {
      const kept = path(projection, harnessId, nativeSessionId);
      return kept && await stat(kept).then((info) => info.isFile(), () => false) ? kept : undefined;
    },
    async forget(projection) {
      if (!projection.spaceId || !SAFE_SESSION_ID.test(projection.id)) return;
      await settling;
      await removeChat(join(deps.storageDir(projection.spaceId), projection.id));
      opened.delete(projection.id);
    },
    settle() {
      const work = (async () => {
        const byHarness = new Map<string, string[]>();
        for await (const { sessionId, chat } of chats()) {
          if (opened.has(sessionId) || await deps.isLive(sessionId)) continue;
          for (const { harnessId, dir } of await harnessDirs(chat)) byHarness.set(harnessId, [...(byHarness.get(harnessId) ?? []), dir]);
        }
        for (const [harnessId, dirs] of byHarness) await deps.provider(harnessId)?.privateHistory?.settle(dirs);
      })();
      // A runtime that starts meanwhile waits for it (`open`).
      settling = work.catch(() => undefined);
      return work;
    },
    async dropDeleted() {
      const report = { removed: 0, failed: 0 };
      for await (const { sessionId, chat } of chats()) {
        try {
          if (!(await deps.wasDeleted(sessionId))) continue;
          await removeChat(chat);
          report.removed += 1;
        } catch {
          report.failed += 1;
        }
      }
      return report;
    },
  };
}
