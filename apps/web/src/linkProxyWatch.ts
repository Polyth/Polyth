/**
 * Is the local Link proxy that serves this page gone?
 *
 * A page of a server elsewhere is served by a proxy on this device, and the
 * tunnel behind that proxy comes back by itself under the same origin. Only a
 * proxy that is gone needs the page to leave for the connection hub. Leaving
 * replaces a page the person is reading or typing in, so a reconnecting tunnel
 * must never look like a missing proxy:
 *
 * - Only an unbroken run of failures counts, checked on this module's own
 *   clock. One answer ends the run.
 * - The run starts again when the page leaves or returns to the screen, and
 *   when the page did not run for a while: a failure from before a freeze says
 *   nothing about the proxy after it.
 * - A refused or wrong answer is the proxy's own; it counts once the native
 *   layer had its time to rebind a listener the system reclaimed.
 * - A timeout is not: the request may be waiting, in the browser's queue for
 *   this origin, behind requests the proxy holds for its tunnel. It counts
 *   only past the longest time the proxy holds one.
 */

/** `down`: nothing answered there, or not this page's proxy. */
export type ProxyProbeResult = "ok" | "down" | "timeout";

/** Why the page gives up on its proxy; recorded as the cause of its leave. */
export type ProxyLostCause = "proxy-down" | "proxy-silent";

/** Refusals for this long: the native rebind (2.5 s after its status read) did
 *  not bring the listener back. */
export const PROXY_DOWN_MS = 5_000;
/** Silence for this long: more than the 15 s the proxy holds a request for its
 *  tunnel, so no queue explains it. */
export const PROXY_SILENT_MS = 20_000;
/** Between two checks of a failing proxy. */
export const PROXY_RECHECK_MS = 1_000;
/** Two failures further apart than this were not consecutive: the page was
 *  frozen in between. Above a recheck plus the probe's own timeout. */
export const PROXY_STALE_GAP_MS = 6_000;

export interface LinkProxyWatchOptions {
  /** The page is on screen now. */
  visible: boolean;
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** One read of the proxy's own answer; it must settle by itself. */
  probe(): Promise<ProxyProbeResult>;
  /** Called once. */
  lost(cause: ProxyLostCause): void;
}

export interface LinkProxyWatch {
  /** The sync connection's status, every time it is published. */
  status(status: string): void;
  visibility(visible: boolean): void;
}

export function createLinkProxyWatch(options: LinkProxyWatchOptions): LinkProxyWatch {
  let reconnecting = false;
  let visible = options.visible;
  let probing = false;
  let done = false;
  let timer: unknown;
  /** Bumped when the run starts again: an answer asked before is ignored. */
  let window = 0;
  let run: { since: number; downSince: number | null; last: number } | null = null;

  const restart = () => {
    run = null;
    window += 1;
    if (timer !== undefined) {
      options.clearTimer(timer);
      timer = undefined;
    }
  };

  const check = () => {
    if (done || probing || timer !== undefined || !reconnecting || !visible) return;
    probing = true;
    const asked = window;
    void options.probe().catch((): ProxyProbeResult => "down").then((result) => {
      probing = false;
      if (done) return;
      if (asked !== window) {
        check();
        return;
      }
      if (result === "ok") {
        run = null;
        return;
      }
      const now = options.now();
      if (!run || now - run.last > PROXY_STALE_GAP_MS) run = { since: now, downSince: null, last: now };
      run.last = now;
      if (result === "timeout") run.downSince = null;
      else run.downSince ??= now;
      const cause: ProxyLostCause | null = run.downSince !== null && now - run.downSince >= PROXY_DOWN_MS
        ? "proxy-down"
        : now - run.since >= PROXY_SILENT_MS ? "proxy-silent" : null;
      if (cause) {
        done = true;
        options.lost(cause);
        return;
      }
      timer = options.setTimer(() => {
        timer = undefined;
        check();
      }, PROXY_RECHECK_MS);
    });
  };

  return {
    status(status) {
      reconnecting = status === "reconnecting";
      if (status === "connected") restart();
      check();
    },
    visibility(next) {
      visible = next;
      restart();
      check();
    },
  };
}
