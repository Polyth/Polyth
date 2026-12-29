import { randomInt } from "node:crypto";

/** How long a code connects a watch. */
export const WATCH_CODE_TTL_MS = 10 * 60_000;
/** Wrong codes the server takes while one is out before that one dies. */
export const WATCH_CODE_MISSES = 10;

interface IssuedCode {
  userId: string;
  expiresAt: number;
  misses: number;
}

/**
 * One-time codes that connect an Apple Watch without a phone: eight digits a
 * signed-in person reads off their own Link page and types on the watch.
 *
 * They live in memory only and are never logged; a restart asks for a new one.
 * A guess is worth little: a code lasts ten minutes and works once, and ten
 * wrong ones anywhere on this server end every code that was out.
 */
export function createWatchCodes(options: { now?: () => number; random?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const random = options.random ?? (() => randomInt(100_000_000));
  const codes = new Map<string, IssuedCode>();
  const sweep = (): void => {
    for (const [code, issued] of codes) if (issued.expiresAt <= now()) codes.delete(code);
  };
  const drop = (userId: string): void => {
    for (const [code, issued] of codes) if (issued.userId === userId) codes.delete(code);
  };
  return {
    /** A new code for this person; the one they had before stops working. */
    issue(userId: string): { code: string; expiresAt: number } {
      sweep();
      drop(userId);
      let code: string;
      do code = String(random()).padStart(8, "0"); while (codes.has(code));
      const expiresAt = now() + WATCH_CODE_TTL_MS;
      codes.set(code, { userId, expiresAt, misses: 0 });
      return { code, expiresAt };
    },
    /** Whose code this is, which uses it up; undefined for a wrong one. */
    take(code: string): string | undefined {
      sweep();
      const issued = codes.get(code);
      if (issued) {
        codes.delete(code);
        return issued.userId;
      }
      for (const [other, out] of codes) if (++out.misses >= WATCH_CODE_MISSES) codes.delete(other);
      return undefined;
    },
    /** Until when this person's code works; null when they have none. */
    pending(userId: string): number | null {
      sweep();
      for (const issued of codes.values()) if (issued.userId === userId) return issued.expiresAt;
      return null;
    },
    drop,
    clear: (): void => codes.clear(),
  };
}

export type WatchCodes = ReturnType<typeof createWatchCodes>;
