// Launch timelines: a client's own record of where one launch spent its time
// (apps/web/src/launchTimeline.ts; docs/agents/performance.md "Launch
// timeline"). Timings and a few flags only, never identifiers or content.
// A record belongs to the person who sent it, inside the Space the request
// resolved to: nobody reads another person's, and nothing leaves the Space.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { atomicWriteSync } from "@polyth/plugins";
import { createSpaceStorage } from "@polyth/tenancy";

export const LAUNCH_TIMELINES_PATH = "/api/client/launch-timelines";
/** A record is about sixty small numbers; this bounds a paired device's body. */
export const LAUNCH_TIMELINE_MAX_BODY_BYTES = 16 * 1024;
/** Kept of each kind: a launch, and a return to a page that stayed alive
 *  (`info.navigation = "resume"`). Returns are several times as frequent, so
 *  one shared window would hold no launch at all. */
const KEPT_PER_PERSON = 60;
const DEFAULT_LIMIT = 20;
const MAX_ENTRIES = 64;
const NAME = /^[A-Za-z0-9:._-]{1,48}$/;
/** Ten years either way of now is a clock, anything else is not a launch. */
const CLOCK_WINDOW_MS = 10 * 365 * 24 * 60 * 60 * 1000;

type Scalar = number | boolean | string;

export interface StoredLaunchTimeline {
  v: 1;
  at: number;
  receivedAt: number;
  /** How the request was authenticated (`paired-device`, `ui-session`, …). */
  client: string;
  marks: Record<string, number>;
  link: Record<string, Scalar>;
  info: Record<string, Scalar>;
}

const invalid = (message: string): Error =>
  Object.assign(new Error(message), { code: "invalid-input" });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Named scalars of a client-supplied object: unknown shapes are dropped, not
 *  stored, and the result is built from entries so no key can reach a
 *  prototype. */
function scalars(raw: unknown, field: string, numbersOnly: boolean): Record<string, Scalar> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw invalid(`${field} must be an object`);
  const entries: [string, Scalar][] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (entries.length >= MAX_ENTRIES) break;
    if (!NAME.test(key)) continue;
    if (typeof value === "number") {
      if (Number.isFinite(value) && Math.abs(value) <= CLOCK_WINDOW_MS) entries.push([key, Math.round(value)]);
    } else if (numbersOnly) {
      continue;
    } else if (typeof value === "boolean") {
      entries.push([key, value]);
    } else if (typeof value === "string" && value.length <= 64) {
      entries.push([key, value]);
    }
  }
  return Object.fromEntries(entries);
}

export function parseLaunchTimeline(raw: unknown, now: number, client: string): StoredLaunchTimeline {
  if (!isRecord(raw) || raw.v !== 1) throw invalid("unsupported launch timeline");
  const at = raw.at;
  if (typeof at !== "number" || !Number.isFinite(at) || Math.abs(at - now) > CLOCK_WINDOW_MS) {
    throw invalid("at must be a unix time in milliseconds");
  }
  return {
    v: 1,
    at: Math.round(at),
    receivedAt: now,
    client: client.slice(0, 32),
    marks: scalars(raw.marks, "marks", true) as Record<string, number>,
    link: scalars(raw.link, "link", false),
    info: scalars(raw.info, "info", false),
  };
}

/** The person's file inside the Space. The name is a digest: a user id is
 *  never used as a path segment. */
function fileFor(space: SpaceContext): string {
  const person = createHash("sha256").update(space.userId).digest("hex").slice(0, 32);
  return createSpaceStorage(space.storageDir).path(`diagnostics/launch-timelines/${person}.json`);
}

function read(file: string): StoredLaunchTimeline[] {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { records?: unknown };
    return Array.isArray(parsed.records) ? parsed.records as StoredLaunchTimeline[] : [];
  } catch {
    // No record yet, or a file that no longer parses: start again.
    return [];
  }
}

const isResume = (record: StoredLaunchTimeline): boolean => record.info?.navigation === "resume";

/** The newest `KEPT_PER_PERSON` launches and as many returns, in arrival order. */
export function retainLaunchTimelines(records: readonly StoredLaunchTimeline[]): StoredLaunchTimeline[] {
  let launches = 0;
  let resumes = 0;
  const kept: StoredLaunchTimeline[] = [];
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!;
    if (isResume(record) ? ++resumes > KEPT_PER_PERSON : ++launches > KEPT_PER_PERSON) continue;
    kept.push(record);
  }
  return kept.reverse();
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw === "") return DEFAULT_LIMIT;
  const limit = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (limit < 1 || limit > KEPT_PER_PERSON) throw invalid(`limit must be an integer from 1 to ${KEPT_PER_PERSON}`);
  return limit;
}

export function launchTimelineRoutes(deps: { now?: () => number } = {}): RouteHandler {
  const now = deps.now ?? Date.now;
  return async (rc) => {
    if (rc.path !== LAUNCH_TIMELINES_PATH) return false;
    if (rc.method === "GET") {
      const limit = parseLimit(rc.url.searchParams.get("limit"));
      // Newest first.
      rc.json(200, { records: read(fileFor(rc.space)).slice(-limit).reverse() });
      return true;
    }
    if (rc.method !== "POST") return false;
    const record = parseLaunchTimeline(await rc.body(), now(), rc.principal.kind);
    const file = fileFor(rc.space);
    const records = retainLaunchTimelines([...read(file), record]);
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteSync(file, JSON.stringify({ v: 1, records }), 0o600);
    rc.json(200, { stored: true });
    return true;
  };
}
