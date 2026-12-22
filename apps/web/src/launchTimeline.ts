// One record per page launch: where the time went between navigation start
// and a usable screen, reported to the server so a real device's launch can be
// read instead of estimated (docs/agents/performance.md "Launch timeline").
//
// Milestones are User Timing marks named `polyth:launch:*` (launchReveal.ts
// writes the reveal's own). This module adds the boot's, keeps the first of
// each name, and after the reveal folds them with the Link client's connect
// phases and the document's navigation and resource timing into one record.
// It imports nothing, so the entry chunk and the sync client can mark freely.

const PREFIX = "polyth:launch:";
/** After the reveal: long enough for the socket and its receipts to land. */
const REPORT_DELAY_MS = 4_000;
/** The default Resource Timing buffer (250) is smaller than a cold boot. */
const RESOURCE_BUFFER = 800;
const MAX_MARKS = 60;
const NAME = /^[A-Za-z0-9:._-]{1,48}$/;

type Scalar = number | boolean | string;

export interface LaunchTimelineRecord {
  v: 1;
  /** Navigation start of this document, unix ms. */
  at: number;
  /** First occurrence of each milestone, ms after `at`. */
  marks: Record<string, number>;
  /** The Link client's connect phases, ms relative to `at` (negative: before
   *  this document), plus its flags. Empty outside the native app. */
  link: Record<string, Scalar>;
  info: Record<string, Scalar>;
}

export interface LaunchTimelineInput {
  timeOrigin: number;
  marks: readonly { name: string; startTime: number }[];
  link: Record<string, unknown>;
  navigation?: Record<string, unknown>;
  resources: readonly LaunchResource[];
  /** This document's origin: only its own requests are told apart by path. */
  origin?: string;
  info: Record<string, Scalar>;
}

/** The fields of a resource timing entry the record reads. */
export interface LaunchResource {
  name?: string;
  transferSize?: number;
  encodedBodySize?: number;
  decodedBodySize?: number;
  responseStatus?: number;
}

/** Requests answered live every time, by the server or the Link proxy itself:
 *  the HTTP cache is never asked about them. */
const LIVE_PATH = /^\/(?:api\/|ws(?:[/?]|$)|__polyth\/)/;

/** What WebKit adds to a body's size to make `transferSize`, as the Resource
 *  Timing specification says to. It has no zero for a cache answer. */
const WEBKIT_HEADER_ALLOWANCE = 300;

type ResourceKind = "live" | "cached" | "revalidated" | "fetched";

/** Where a launch request was answered from.
 *
 *  Chromium reports a cache answer as `transferSize` 0 with the body's sizes
 *  kept. WebKit (the phone app) never does: its cache answers carry either no
 *  sizes at all, or the fixed header allowance with an empty encoded body. The
 *  first rule alone counted none of a phone's launches as cached. A `304` is
 *  told apart only where the browser reports the status; where it does not, a
 *  revalidated file counts as cached, which is what it cost: no body. */
function resourceKind(resource: LaunchResource, origin: string | undefined): ResourceKind {
  const name = typeof resource.name === "string" ? resource.name : "";
  const path = origin && name.startsWith(`${origin}/`) ? name.slice(origin.length) : null;
  if (path !== null && LIVE_PATH.test(path)) return "live";
  if (whole(resource.responseStatus) === 304) return "revalidated";
  const transferred = whole(resource.transferSize) ?? 0;
  const encoded = whole(resource.encodedBodySize) ?? 0;
  const decoded = whole(resource.decodedBodySize) ?? 0;
  if (transferred === 0) return decoded > 0 || path !== null ? "cached" : "fetched";
  return transferred === WEBKIT_HEADER_ALLOWANCE && encoded === 0 ? "cached" : "fetched";
}

const seen = new Set<string>();
let closed = false;
let link: Record<string, unknown> = {};
let hiddenDuringLaunch = false;
let started = false;
let reporting = false;
let resolveRevealed: () => void = () => undefined;
const revealedOnce = new Promise<void>((resolve) => { resolveRevealed = resolve; });

const timing = (): Performance | null =>
  typeof performance !== "undefined" && typeof performance.mark === "function" ? performance : null;

/** First call of the entry chunk: widen the resource buffer before the app
 *  graph's requests fill it, and note a launch that ran in the background
 *  (its timers are throttled, so its numbers are not a launch's). */
export function startLaunchTimeline(): void {
  if (started) return;
  started = true;
  try {
    timing()?.setResourceTimingBufferSize?.(RESOURCE_BUFFER);
  } catch {
    // The default buffer still holds the first 250 requests.
  }
  if (typeof document !== "undefined") {
    hiddenDuringLaunch = document.visibilityState === "hidden";
    document.addEventListener("visibilitychange", () => {
      if (!closed && document.visibilityState === "hidden") hiddenDuringLaunch = true;
    });
  }
  markLaunch("script");
}

/** Note a milestone once. Later occurrences (a reconnect's socket, a second
 *  hold) are ignored, and nothing is recorded once the record is built, so a
 *  long-lived page does not grow its timeline. */
export function markLaunch(name: string): void {
  if (closed || seen.has(name) || seen.size >= MAX_MARKS) return;
  seen.add(name);
  try {
    timing()?.mark(`${PREFIX}${name}`);
  } catch {
    // The launch does not depend on its trace.
  }
  if (name === "revealed") resolveRevealed();
}

/** The `launch` object of the Link loopback's client-context answer. */
export function noteLinkLaunch(raw: unknown): void {
  if (closed || typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
  link = raw as Record<string, unknown>;
}

const whole = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;

/** Pure: everything a launch observed, as one bounded record. */
export function buildLaunchTimeline(input: LaunchTimelineInput): LaunchTimelineRecord {
  const marks = new Map<string, number>();
  for (const mark of input.marks) {
    if (!mark.name.startsWith(PREFIX)) continue;
    const name = mark.name.slice(PREFIX.length);
    if (!NAME.test(name) || marks.has(name) || marks.size >= MAX_MARKS) continue;
    const at = whole(mark.startTime);
    if (at !== null) marks.set(name, at);
  }
  const navigation = input.navigation ?? {};
  for (const [name, key] of [
    ["nav:response", "responseStart"],
    ["nav:interactive", "domInteractive"],
    ["nav:content-loaded", "domContentLoadedEventEnd"],
  ] as const) {
    const at = whole(navigation[key]);
    if (at !== null && at > 0) marks.set(name, at);
  }
  const phases = new Map<string, Scalar>();
  for (const [key, value] of Object.entries(input.link)) {
    if (!NAME.test(key)) continue;
    if (typeof value === "boolean") phases.set(key, value);
    else if (typeof value === "string" && value.length <= 24) phases.set(key, value);
    else {
      // The client reports wall-clock instants; the record keeps them on this
      // document's clock so they line up with the marks.
      const at = whole(value);
      if (at !== null) phases.set(key, at - Math.round(input.timeOrigin));
    }
  }
  let transferBytes = 0;
  let liveBytes = 0;
  const kinds: Record<ResourceKind, number> = { live: 0, cached: 0, revalidated: 0, fetched: 0 };
  for (const resource of input.resources) {
    const transferred = whole(resource.transferSize) ?? 0;
    const kind = resourceKind(resource, input.origin);
    kinds[kind] += 1;
    transferBytes += transferred;
    if (kind === "live") liveBytes += transferred;
  }
  const navigationType = typeof navigation.type === "string" ? navigation.type.slice(0, 16) : "";
  return {
    v: 1,
    at: Math.round(input.timeOrigin),
    marks: Object.fromEntries(marks),
    link: Object.fromEntries(phases),
    info: {
      ...input.info,
      ...(navigationType ? { navigation: navigationType } : {}),
      resources: input.resources.length,
      resourcesCached: kinds.cached,
      resourcesRevalidated: kinds.revalidated,
      resourcesFetched: kinds.fetched,
      resourcesLive: kinds.live,
      transferBytes,
      liveBytes,
    },
  };
}

const platformOf = (userAgent: string): string =>
  /iPhone|iPad|iPod/.test(userAgent) ? "ios" : /Android/.test(userAgent) ? "android" : "other";

/** Report this launch once, a moment after its veil lifted. `send` is the
 *  caller's API call: this module stays free of the app graph. A failed report
 *  is dropped; the next launch writes its own. */
export function reportLaunchTimelineOnce(
  send: (record: LaunchTimelineRecord) => Promise<unknown>,
  info: { native: boolean; build: string; extra?: Record<string, Scalar> },
): void {
  if (reporting) return;
  reporting = true;
  void revealedOnce.then(() => {
    setTimeout(() => {
      const perf = timing();
      if (!perf || typeof perf.getEntriesByType !== "function") return;
      closed = true;
      let record: LaunchTimelineRecord;
      try {
        const navigation = perf.getEntriesByType("navigation")[0] as unknown as Record<string, unknown> | undefined;
        record = buildLaunchTimeline({
          timeOrigin: perf.timeOrigin,
          marks: perf.getEntriesByType("mark"),
          link,
          navigation: navigation
            ? {
              type: navigation.type,
              responseStart: navigation.responseStart,
              domInteractive: navigation.domInteractive,
              domContentLoadedEventEnd: navigation.domContentLoadedEventEnd,
            }
            : undefined,
          resources: perf.getEntriesByType("resource") as PerformanceResourceTiming[],
          origin: typeof location === "undefined" ? undefined : location.origin,
          info: {
            // How the previous document ended and why this one replaced it
            // (pageLife.ts); the fixed fields below win over a same-named one.
            ...info.extra,
            kind: info.native ? "native" : "browser",
            platform: platformOf(typeof navigator === "undefined" ? "" : navigator.userAgent),
            build: info.build.slice(0, 64),
            hidden: hiddenDuringLaunch,
            width: typeof innerWidth === "number" ? innerWidth : 0,
            height: typeof innerHeight === "number" ? innerHeight : 0,
          },
        });
      } catch {
        return;
      }
      link = {};
      void send(record).catch(() => undefined);
    }, REPORT_DELAY_MS);
  });
}
