// Why this document replaced the one before it, and how that one ended.
//
// A page of the phone app is replaced in several ways (the proxy probe's
// bounce, the launch failsafe, a native recovery load, WebKit ending the
// content process, a reload behind the veil) and its launch timeline alone
// cannot tell them apart: every one of them is a `navigate`. Each document
// therefore leaves a small note in its origin's storage, and the next one reads
// it into its timeline (docs/agents/performance.md "Launch timeline").
//
// Times and a short cause only, never a path or an identifier. It imports
// nothing, so the entry chunk can start it before the app graph loads.

const KEY = "polyth:page-life";
/** A leave older than this did not cause the document that reads it. */
const LEAVE_FRESH_MS = 120_000;
/** A second cause within this of the first describes the same leave. */
const LEAVE_SAME_MS = 5_000;
const CAUSE = /^[a-z0-9-]{1,24}$/;

/** Dispatched on `window` by code that cannot import this module (the mobile
 *  runtime's return to the Connection Hub); `detail` is the cause. */
export const PAGE_LEAVE_EVENT = "polyth:page-leave";

interface PageLifeState {
  v: 1;
  /** When this document last came on screen, unix ms. */
  visibleAt?: number;
  /** When it last left the screen. */
  hiddenAt?: number;
  /** How long it had been off screen before `visibleAt`. */
  hiddenFor?: number;
  /** `pagehide` ran: it was navigated away, not ended by the system. */
  ended?: boolean;
  leave?: { cause: string; at: number };
}

type Scalar = number | string;

const instant = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

/**
 * Pure: what the previous document's note says about this one, as timeline
 * `info` fields.
 *
 * - `cause`: the reason the page gave for leaving, when it gave one.
 * - `prevEnded`: `unload` after a navigation, `none` when nothing ran at its
 *   end (the system ended its process, or the whole app).
 * - `prevVisibleAgo`: it was on screen, and came there this long before this
 *   document started. A few seconds means a live page was replaced just after
 *   the person returned to it; `prevHiddenFor` is how long they had been away.
 * - `prevHiddenAgo`: it was off screen, and had been for this long.
 */
export function describePreviousPage(raw: unknown, now: number): Record<string, Scalar> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const state = raw as Partial<PageLifeState>;
  if (state.v !== 1) return {};
  const info: Record<string, Scalar> = { prevEnded: state.ended === true ? "unload" : "none" };
  const leave = state.leave;
  const leftAt = instant(leave?.at);
  if (leave && leftAt !== null && typeof leave.cause === "string" && CAUSE.test(leave.cause)
    && now - leftAt >= 0 && now - leftAt <= LEAVE_FRESH_MS) {
    info.cause = leave.cause;
  }
  const visibleAt = instant(state.visibleAt);
  const hiddenAt = instant(state.hiddenAt);
  if (hiddenAt !== null && (visibleAt === null || hiddenAt >= visibleAt)) {
    info.prevHiddenAgo = Math.max(0, Math.round(now - hiddenAt));
  } else if (visibleAt !== null) {
    info.prevVisibleAgo = Math.max(0, Math.round(now - visibleAt));
    const hiddenFor = instant(state.hiddenFor);
    if (hiddenFor !== null) info.prevHiddenFor = Math.round(hiddenFor);
  }
  return info;
}

let current: PageLifeState | null = null;
let previous: Record<string, Scalar> = {};

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function write(): void {
  if (!current) return;
  try {
    storage()?.setItem(KEY, JSON.stringify(current));
  } catch {
    // Storage is full or denied: the next launch reports no cause.
  }
}

/** What the previous document of this origin left, for this launch's timeline. */
export function pageLifeInfo(): Record<string, Scalar> {
  return previous;
}

/**
 * The page is about to replace itself, and why. The first cause of a leave is
 * kept: a bounce through the hub also announces its own generic one.
 */
export function notePageLeave(cause: string, now: number = Date.now()): void {
  if (!current || !CAUSE.test(cause)) return;
  if (current.leave && now - current.leave.at < LEAVE_SAME_MS) return;
  current.leave = { cause, at: now };
  write();
}

/** First call of the entry chunk: read the previous document's note, then keep
 *  this document's own up to date. */
export function startPageLife(): void {
  if (current || typeof document === "undefined" || typeof window === "undefined") return;
  const store = storage();
  const origin = typeof performance !== "undefined" && Number.isFinite(performance.timeOrigin)
    ? performance.timeOrigin
    : Date.now();
  try {
    const raw = store?.getItem(KEY);
    previous = raw ? describePreviousPage(JSON.parse(raw), origin) : {};
  } catch {
    previous = {};
  }
  const now = Date.now();
  current = document.visibilityState === "hidden" ? { v: 1, hiddenAt: now } : { v: 1, visibleAt: now };
  write();
  document.addEventListener("visibilitychange", () => {
    if (!current) return;
    const at = Date.now();
    if (document.visibilityState === "hidden") {
      current.hiddenAt = at;
    } else {
      if (current.hiddenAt !== undefined) current.hiddenFor = Math.max(0, at - current.hiddenAt);
      current.visibleAt = at;
    }
    write();
  });
  window.addEventListener("pagehide", () => {
    if (!current) return;
    current.ended = true;
    write();
  });
  // A page restored from the back/forward cache is the same document again.
  window.addEventListener("pageshow", (event) => {
    if (!current || !(event as PageTransitionEvent).persisted) return;
    delete current.ended;
    write();
  });
  window.addEventListener(PAGE_LEAVE_EVENT, (event) => {
    const cause = (event as CustomEvent<unknown>).detail;
    if (typeof cause === "string") notePageLeave(cause);
  });
}
