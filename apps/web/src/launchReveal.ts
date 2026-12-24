// A phone or native boot shows the launch veil (index.html) until
// the workspace underneath is complete, then lifts it once. Everything that
// used to pop in at its own pace — theme and wallpaper from the synced
// settings, the project registry, the restored session or fresh-chat hero,
// package composer buttons, the branch label — settles behind the veil, so
// the first frame the user sees is the finished screen. Every wait is capped:
// a slow server reveals honest loading states instead of an endless splash.
//
// The decision is a pure function of observed progress (decideLaunchReveal);
// the controller below only feeds it milestones and lifts the veil.
import type { LaunchVeil } from "@polyth/mobile/launch";
import { markLaunch } from "./launchTimeline.ts";

type LaunchBootPhase = "checking" | "setup" | "restart" | "locked" | "password-change" | "ready" | "unavailable";

/** Milestones in ms on one clock (performance.now() of the document). */
export interface LaunchProgress {
  phase: LaunchBootPhase;
  /** When the current phase's screen was committed. */
  committedAt: number | null;
  /** When projects and the initial selection (session or fresh chat) were restored. */
  hydratedAt: number | null;
  settingsSettled: boolean;
  /** The last launch's look was put on screen before the first render
   *  (settingsSync.restoreRememberedLook). Settings still decide more than the
   *  look (composer buttons, hero widgets), so the veil holds for them, but
   *  only for settingsGraceMs after hydration instead of up to settledCapMs;
   *  the server's answer replaces the remembered look when it arrives. */
  lookRestored?: boolean;
  packagesSettled: boolean;
  /** Critical first-screen reads still in flight (e.g. the composer's branch). */
  holds: number;
  /** Last structural or text change inside the app root. */
  lastChangeAt: number;
  /** When the last thing waited for arrived: a hold's read, the settings, the
   *  packages. Null before the first one. */
  clearedAt: number | null;
  /** The first screen is a restored chat on a phone, which it fills. The
   *  widgets, the recent chats and the branch chip are a fresh chat's; a
   *  composer button a package adds fades in on its own (MobileComposerRail).
   *  Waiting for them kept the finished chat behind the veil. */
  chat?: boolean;
}

export const LAUNCH_REVEAL_TIMING = {
  /** The screen must stop changing for this long before it is shown: six
   *  frames, enough to tell a finished screen from a pause between renders. */
  quietMs: 100,
  /** With everything the first screen depends on in place, wait this long at
   *  most for it to stop changing. What still changes then is a badge, a count
   *  or a label: each answer used to restart the wait, and a launch that gets
   *  its answers one by one sat finished behind the veil for up to 0.7 s. */
  quietCapMs: 250,
  /** Sign-in, setup and error screens show at the latest this long after they commit. */
  phaseCapMs: 600,
  /** Packages may add composer buttons and hero widgets this long after the
   *  workspace committed, which is when they start loading; a later one fades
   *  in on its own (MobileComposerRail). Kept short: a workspace on screen
   *  beats waiting for its last launcher. Counted from hydration it was spent
   *  a second time by a launch whose first screen took long to restore (the
   *  chat of a tapped notification): the chat sat finished behind the veil. */
  packagesGraceMs: 450,
  /** With a remembered look on screen, how long after hydration the settings
   *  answer may still hold the veil. Without one the hold runs to settledCapMs. */
  settingsGraceMs: 600,
  /** Critical first-screen reads may finish this long after hydration. The
   *  chat itself is on screen by then; what they add is a label, the row list
   *  or the final font, not worth more than a glance at the mark. */
  holdsGraceMs: 600,
  /** After hydration, show whatever is there by now. */
  settledCapMs: 3_200,
  /** Never keep a document behind the veil longer than this. */
  hardCapMs: 9_000,
  /** A boot still running by then gets the breathing mark and a status line. */
  waitingAfterMs: 1_600,
} as const;

type LaunchRevealTiming = typeof LAUNCH_REVEAL_TIMING;

type LaunchRevealDecision =
  | { reveal: true; reason: "phase" | "settled" | "changing" | "settle-cap" | "hard-cap" }
  | { reveal: false; wakeAt: number };

export function decideLaunchReveal(
  progress: LaunchProgress,
  now: number,
  timing: LaunchRevealTiming = LAUNCH_REVEAL_TIMING,
): LaunchRevealDecision {
  if (now >= timing.hardCapMs) return { reveal: true, reason: "hard-cap" };
  if (progress.phase === "checking" || progress.committedAt === null) {
    return { reveal: false, wakeAt: timing.hardCapMs };
  }
  // Sign-in, setup and the unreachable-server card are complete screens of
  // their own: show them as soon as they stop changing.
  if (progress.phase !== "ready") {
    const quietAt = Math.max(progress.lastChangeAt, progress.committedAt) + timing.quietMs;
    const showAt = Math.min(quietAt, progress.committedAt + timing.phaseCapMs);
    return now >= showAt ? { reveal: true, reason: "phase" } : { reveal: false, wakeAt: showAt };
  }
  if (progress.hydratedAt === null) return { reveal: false, wakeAt: timing.hardCapMs };

  const sinceHydrated = now - progress.hydratedAt;
  if (sinceHydrated >= timing.settledCapMs) return { reveal: true, reason: "settle-cap" };
  const wakes = [progress.hydratedAt + timing.settledCapMs];
  let blocked = false;
  if (!progress.settingsSettled) {
    if (!progress.lookRestored) blocked = true;
    else if (sinceHydrated < timing.settingsGraceMs) {
      blocked = true;
      wakes.push(progress.hydratedAt + timing.settingsGraceMs);
    }
  }
  const packagesGraceEnds = progress.committedAt + timing.packagesGraceMs;
  if (!progress.packagesSettled && !progress.chat && now < packagesGraceEnds) {
    blocked = true;
    wakes.push(packagesGraceEnds);
  }
  if (progress.holds > 0 && sinceHydrated < timing.holdsGraceMs) {
    blocked = true;
    wakes.push(progress.hydratedAt + timing.holdsGraceMs);
  }
  if (blocked) return { reveal: false, wakeAt: Math.min(...wakes) };

  const inPlaceAt = Math.max(progress.committedAt, progress.hydratedAt, progress.clearedAt ?? 0);
  const quietAt = Math.max(progress.lastChangeAt, progress.committedAt, progress.hydratedAt) + timing.quietMs;
  if (now >= quietAt) return { reveal: true, reason: "settled" };
  if (now >= inPlaceAt + timing.quietCapMs) return { reveal: true, reason: "changing" };
  return { reveal: false, wakeAt: Math.min(quietAt, inPlaceAt + timing.quietCapMs, ...wakes) };
}

// ---- controller ---------------------------------------------------------------

const progress: LaunchProgress = {
  phase: "checking",
  committedAt: null,
  hydratedAt: null,
  settingsSettled: false,
  packagesSettled: false,
  holds: 0,
  lastChangeAt: 0,
  clearedAt: null,
};
const holds = new Map<symbol, LaunchHold>();
/** Whether the first screen waits for it at all (`LaunchProgress.chat`). */
const awaited = (what: LaunchHold | "packages"): boolean => !progress.chat || what === "fonts";
const heldBy = (): number => [...holds.values()].filter(awaited).length;
/** Streaming transcript text and live status lines keep changing for as long
 *  as a turn runs: content arriving, not a screen still assembling. */
const LIVE_CONTENT = ".timeline, [aria-live]";

function assembling(record: MutationRecord): boolean {
  const node = record.target;
  const element = node.nodeType === 1 ? node as Element : node.parentElement;
  return !element?.closest(LIVE_CONTENT);
}

let veil: LaunchVeil | null = null;
let waitingStatus: (() => string) | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let waitingTimer: ReturnType<typeof setTimeout> | null = null;
let observer: MutationObserver | null = null;
let revealed = true;

/** The document's clock: caps count from navigation start, when the veil
 *  first painted. */
const documentClock = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());
let now = documentClock;

/** Each milestone as a User Timing mark (`polyth:launch:*`) while a veil is
 *  up, so a reveal that came late can be read off the document's own timeline:
 *  which condition cleared last, and when the screen last changed. */
function trace(name: string, detail?: Record<string, number | string | null>): void {
  if (revealed || typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(`polyth:launch:${name}`, detail ? { detail } : undefined);
  } catch {
    // An engine without mark options: the launch does not depend on its trace.
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== "function") {
      setTimeout(resolve, 16);
      return;
    }
    requestAnimationFrame(() => resolve());
  });
}

function stop(): void {
  if (timer !== null) clearTimeout(timer);
  if (waitingTimer !== null) clearTimeout(waitingTimer);
  timer = null;
  waitingTimer = null;
  observer?.disconnect();
  observer = null;
}

function reveal(): void {
  if (revealed) return;
  revealed = true;
  stop();
  const current = veil;
  // Two frames: React's last commit is laid out and painted under the veil
  // before it starts to clear.
  markLaunch("revealed");
  void nextFrame().then(nextFrame).then(() => current?.lift()).then(() => markLaunch("veil-gone"));
}

function evaluate(): void {
  if (revealed) return;
  const at = now();
  const decision = decideLaunchReveal({ ...progress, holds: heldBy() }, at);
  if (decision.reveal) {
    trace(`reveal:${decision.reason}`, {
      hydratedAt: progress.hydratedAt === null ? null : Math.round(progress.hydratedAt),
      lastChangeAt: Math.round(progress.lastChangeAt),
      holds: holds.size,
    });
    reveal();
    return;
  }
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    evaluate();
  }, Math.max(16, decision.wakeAt - at));
}

/**
 * Start holding the veil for this document. A no-op when no veil is on screen
 * (desktop browsers), so every milestone call below is free there.
 */
export function startLaunchReveal(options: {
  veil: LaunchVeil;
  /** The status line shown once the boot is slow; read lazily (locale). */
  waitingStatus?: () => string;
  /** Tests only: a clock starting at the veil's first paint. */
  clock?: () => number;
}): void {
  if (!options.veil.active || !revealed) return;
  now = options.clock ?? documentClock;
  veil = options.veil;
  revealed = false;
  waitingStatus = options.waitingStatus ?? null;
  progress.lastChangeAt = now();
  const root = typeof document !== "undefined" ? document.getElementById("root") : null;
  if (root && typeof MutationObserver === "function") {
    // Attribute churn (an input's state, aria flags) never moves pixels the
    // way an arriving button or a changed label does; only those count.
    observer = new MutationObserver((records) => {
      if (records.some(assembling)) progress.lastChangeAt = now();
    });
    observer.observe(root, { childList: true, characterData: true, subtree: true });
  }
  waitingTimer = setTimeout(() => {
    waitingTimer = null;
    if (!revealed) veil?.wait(waitingStatus?.() ?? null);
  }, Math.max(0, LAUNCH_REVEAL_TIMING.waitingAfterMs - now()));
  evaluate();
}

/** The boot phase whose screen just committed (sign-in, setup, workspace…). */
export function noteLaunchPhase(phase: LaunchBootPhase): void {
  if (progress.phase === phase && progress.committedAt !== null) return;
  progress.phase = phase;
  progress.committedAt = phase === "checking" ? null : now();
  trace(`phase:${phase}`);
  evaluate();
}

/** Projects are listed and the initial session or fresh chat is restored.
 *  `chat`: that is a chat, on a phone (`LaunchProgress.chat`). */
export function noteLaunchHydrated(screen: { chat?: boolean } = {}): void {
  if (progress.hydratedAt !== null) return;
  progress.hydratedAt = now();
  progress.chat = screen.chat === true;
  trace("hydrated");
  // The first screen's text is laid out by now: a web font still loading
  // would reflow it right after the reveal.
  const fonts = typeof document !== "undefined" ? (document as Document & { fonts?: FontFaceSet }).fonts : undefined;
  if (!revealed && fonts?.status === "loading") {
    const release = holdLaunchReveal("fonts");
    void fonts.ready.then(release, release);
  }
  evaluate();
}

export function noteLaunchSettingsSettled(): void {
  if (progress.settingsSettled) return;
  progress.settingsSettled = true;
  progress.clearedAt = now();
  trace("settings");
  evaluate();
}

export function noteLaunchLookRestored(): void {
  if (progress.lookRestored) return;
  progress.lookRestored = true;
  trace("look");
  evaluate();
}

export function noteLaunchPackagesSettled(): void {
  if (progress.packagesSettled) return;
  progress.packagesSettled = true;
  if (awaited("packages")) progress.clearedAt = now();
  trace("packages");
  evaluate();
}

/** What a hold waits for. The launch's record names it (`hold:branch`,
 *  `release:branch`), so a veil that came off late says what kept it. */
type LaunchHold = "branch" | "branches" | "chats" | "fonts";

/**
 * Keep the veil while a read the first screen depends on is in flight (for
 * example the branch label of the fresh-chat composer). Bounded by the
 * reveal's grace and caps; returns the release.
 */
export function holdLaunchReveal(what: LaunchHold): () => void {
  if (revealed) return () => undefined;
  const token = Symbol(what);
  holds.set(token, what);
  trace(`hold:${what}`, { holds: holds.size });
  return () => {
    if (!holds.delete(token)) return;
    if (awaited(what)) progress.clearedAt = now();
    trace(`release:${what}`, { holds: holds.size });
    evaluate();
  };
}

/** Test seam: forget this document's launch (the controller is a singleton). */
export function resetLaunchRevealForTest(): void {
  stop();
  revealed = true;
  veil = null;
  waitingStatus = null;
  holds.clear();
  now = documentClock;
  Object.assign(progress, {
    phase: "checking",
    committedAt: null,
    hydratedAt: null,
    settingsSettled: false,
    lookRestored: false,
    packagesSettled: false,
    holds: 0,
    lastChangeAt: 0,
    clearedAt: null,
    chat: false,
  } satisfies LaunchProgress);
}
