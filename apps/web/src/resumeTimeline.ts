// One record per return to a page that stayed alive: how long the person was
// away and how long the connection took to be usable again. A launch has its
// timeline (launchTimeline.ts); a return had no number at all, so "it
// reconnects slowly" could only be guessed at. The record goes to the same
// place with `info.navigation = "resume"` (docs/agents/performance.md "Launch
// timeline").
import { buildLaunchTimeline, type LaunchTimelineRecord } from "./launchTimeline.ts";

/** Shorter absences keep their socket and say nothing about a reconnect. */
export const RESUME_MIN_HIDDEN_MS = 15_000;
/** A socket kept through the absence is proven by the sync client's own probe
 *  (2 s) before this passes. */
export const RESUME_SETTLE_MS = 3_000;
/** A return that has not connected by now is reported as it stands. */
export const RESUME_GIVE_UP_MS = 45_000;

type Scalar = number | boolean | string;

export interface ResumeTimelineDeps {
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** The Link client's phases (`launch` of its client-context answer); empty
   *  where no Link proxy serves the page. */
  linkPhases(): Promise<Record<string, unknown>>;
  info(): Record<string, Scalar>;
  send(record: LaunchTimelineRecord): void;
}

export interface ResumeTimeline {
  hidden(): void;
  visible(): void;
  /** Every sync status, also outside a return: the last one is where a return starts. */
  status(status: string): void;
}

interface Run {
  at: number;
  hiddenFor: number;
  /** ms after the return at which the connection was first not `connected`;
   *  `null` while it still is. */
  lostAfter: number | null;
  settle: unknown;
  giveUp: unknown;
}

export function createResumeTimeline(deps: ResumeTimelineDeps): ResumeTimeline {
  let hiddenAt: number | null = null;
  let status = "connecting";
  let run: Run | null = null;

  const stop = (): Run | null => {
    const stopped = run;
    if (stopped) {
      deps.clearTimer(stopped.settle);
      deps.clearTimer(stopped.giveUp);
    }
    run = null;
    return stopped;
  };

  const finish = (outcome: "kept" | "reconnected" | "timeout"): void => {
    const done = stop();
    if (!done) return;
    const connectedAfter = outcome === "reconnected" ? deps.now() - done.at : null;
    const marks = [
      ...(done.lostAfter === null ? [] : [{ name: "polyth:launch:resume:lost", startTime: done.lostAfter }]),
      ...(connectedAfter === null ? [] : [{ name: "polyth:launch:resume:connected", startTime: connectedAfter }]),
    ];
    void deps.linkPhases().catch(() => ({})).then((link) => {
      deps.send(buildLaunchTimeline({
        timeOrigin: done.at,
        marks,
        link,
        navigation: { type: "resume" },
        resources: [],
        info: { ...deps.info(), outcome, hiddenFor: done.hiddenFor },
      }));
    });
  };

  return {
    hidden() {
      hiddenAt = deps.now();
      // Left again before the return settled: that return has no result.
      stop();
    },
    visible() {
      if (hiddenAt === null) return;
      const at = deps.now();
      const hiddenFor = at - hiddenAt;
      hiddenAt = null;
      if (hiddenFor < RESUME_MIN_HIDDEN_MS) return;
      stop();
      const kept = status === "connected";
      run = {
        at,
        hiddenFor,
        lostAfter: kept ? null : 0,
        settle: kept ? deps.setTimer(() => finish("kept"), RESUME_SETTLE_MS) : undefined,
        giveUp: deps.setTimer(() => finish("timeout"), RESUME_GIVE_UP_MS),
      };
    },
    status(next) {
      status = next;
      if (!run) return;
      if (next !== "connected") {
        if (run.lostAfter === null) {
          run.lostAfter = deps.now() - run.at;
          deps.clearTimer(run.settle);
        }
      } else if (run.lostAfter !== null) {
        finish("reconnected");
      }
    },
  };
}
