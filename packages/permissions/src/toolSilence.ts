// How long a command may stay silent before Polyth stops it, per Space.
// Unreadable storage and unknown values read as the ten-minute default.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  DEFAULT_TOOL_SILENCE_MINUTES, TOOL_HARD_LIMIT_MINUTES, isToolSilenceMinutes, toolSilenceMinutesAt,
  type ToolSilenceLimit, type ToolSilenceMinutes,
} from "@polyth/contracts";
import { atomicWriteSync } from "@polyth/plugins";

export interface ToolSilenceState extends ToolSilenceLimit {
  /** Bumped by every write; 0 for a Space that never changed it. */
  revision: number;
}

export interface ToolSilenceService {
  get(spaceId: string): ToolSilenceState;
  /** The limit of a silence that began at `since`. */
  limitMs(spaceId: string | undefined, since: number): number;
  /** Refused with a `conflict` code when `expectedRevision` is stale. */
  set(spaceId: string, minutes: ToolSilenceMinutes, userId: string, expectedRevision?: number): ToolSilenceState;
}

const DEFAULT: ToolSilenceState = { minutes: DEFAULT_TOOL_SILENCE_MINUTES, revision: 0 };
/** An earlier limit matters while a call that was quiet under it can still
 *  run: the hard limit, and a wait for a person restarts the silence. */
const EARLIER_KEPT_MS = TOOL_HARD_LIMIT_MINUTES * 60_000;
const EARLIER_MAX = 20;

const parse = (raw: unknown): ToolSilenceState => {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (!isToolSilenceMinutes(value.minutes)) return DEFAULT;
  const earlier = (Array.isArray(value.earlier) ? value.earlier : []).filter(
    (entry): entry is { minutes: ToolSilenceMinutes; until: number } =>
      Boolean(entry) && isToolSilenceMinutes(entry.minutes) && typeof entry.until === "number");
  return {
    minutes: value.minutes,
    ...(earlier.length ? { earlier } : {}),
    revision: Number.isSafeInteger(value.revision) && Number(value.revision) > 0 ? Number(value.revision) : 0,
  };
};

export function createToolSilenceService(
  fileOf: (spaceId: string) => string | undefined,
  now: () => number = Date.now,
): ToolSilenceService {
  const cache = new Map<string, ToolSilenceState>();
  /** Throws for anything but a missing file. */
  const load = (spaceId: string): ToolSilenceState => {
    const cached = cache.get(spaceId);
    if (cached) return cached;
    const file = fileOf(spaceId);
    let state = DEFAULT;
    if (file) {
      try {
        state = parse(JSON.parse(readFileSync(file, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      cache.set(spaceId, state);
    }
    return state;
  };
  // A failed read is not cached, so it does not pin the answer.
  const read = (spaceId: string): ToolSilenceState => {
    try { return load(spaceId); } catch { return DEFAULT; }
  };
  return {
    get: (spaceId) => structuredClone(read(spaceId)),
    limitMs: (spaceId, since) => toolSilenceMinutesAt(spaceId ? read(spaceId) : DEFAULT, since) * 60_000,
    set(spaceId, minutes, userId, expectedRevision) {
      if (!isToolSilenceMinutes(minutes)) {
        throw Object.assign(new Error("minutes must be 10, 20, 30 or 60"), { code: "invalid-input" });
      }
      const file = fileOf(spaceId);
      if (!file) throw Object.assign(new Error("Space storage is unavailable"), { code: "unavailable" });
      const current = read(spaceId);
      if (expectedRevision !== undefined && expectedRevision !== current.revision) {
        throw Object.assign(new Error("The limit was changed elsewhere; reload it and try again"), { code: "conflict" });
      }
      if (minutes === current.minutes) return structuredClone(current);
      const at = now();
      const next: ToolSilenceState = {
        minutes,
        earlier: [...(current.earlier ?? []).filter((entry) => entry.until > at - EARLIER_KEPT_MS), { minutes: current.minutes, until: at }]
          .slice(-EARLIER_MAX),
        revision: current.revision + 1,
      };
      mkdirSync(dirname(file), { recursive: true });
      // Disk first: the cache only ever holds a stored record.
      atomicWriteSync(file, `${JSON.stringify({ ...next, changedAt: at, changedBy: userId }, null, 2)}\n`);
      cache.set(spaceId, next);
      return structuredClone(next);
    },
  };
}
