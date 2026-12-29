// A held request: the watch keeps one GET open and is answered when something
// changed. watchOS gives an app no WebSocket, so this is its live update.
import type { RouteRequest } from "@polyth/contracts";
import { WAIT_MAX_MS, watchError } from "./model.ts";

/** Requests one person may hold open at once; more are answered at once. */
const HELD_MAX = 6;
const held = new Map<string, number>();

/** `wait=<ms>`: how long the caller would wait for news; 0 without it. */
export function waitOf(rc: Pick<RouteRequest, "url">): number {
  const raw = rc.url.searchParams.get("wait");
  if (raw === null) return 0;
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms < 0) throw watchError("invalid");
  return Math.min(ms, WAIT_MAX_MS);
}

/** Build the answer, and while it is the one the caller has already (`tag`),
 *  wait for a wake and build again. `settle` lets a burst (an answer being
 *  written) land in one reply. Unchanged after all: `{ same, tag }`. */
export async function holdUntilChanged<T extends { tag: string }>(
  rc: Pick<RouteRequest, "url" | "res" | "space">,
  build: () => Promise<T>,
  wake: (ms: number, signal: AbortSignal) => Promise<void> | undefined,
  settle: number,
): Promise<T | { same: true; tag: string }> {
  const tag = rc.url.searchParams.get("tag");
  const wait = tag ? waitOf(rc) : 0;
  const who = `${rc.space.spaceId}/${rc.space.userId}`;
  const now = held.get(who) ?? 0;
  if (!wait || now >= HELD_MAX) {
    const answer = await build();
    return answer.tag === tag ? { same: true, tag: answer.tag } : answer;
  }
  held.set(who, now + 1);
  const gone = new AbortController();
  const close = () => gone.abort();
  rc.res.once("close", close);
  const deadline = Date.now() + wait;
  try {
    for (;;) {
      // Listen before reading, so nothing that happens meanwhile is missed.
      const woke = wake(Math.max(0, deadline - Date.now()), gone.signal);
      const answer = await build();
      if (answer.tag !== tag) return answer;
      if (!woke || gone.signal.aborted || Date.now() >= deadline) return { same: true, tag: answer.tag };
      await woke;
      if (gone.signal.aborted) return { same: true, tag: answer.tag };
      await new Promise((done) => setTimeout(done, Math.min(settle, Math.max(0, deadline - Date.now()))));
    }
  } finally {
    gone.abort();
    rc.res.off("close", close);
    const left = (held.get(who) ?? 1) - 1;
    if (left > 0) held.set(who, left); else held.delete(who);
  }
}
