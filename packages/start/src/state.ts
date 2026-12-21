// Start's per-Space record of the people it serves. Ids, timestamps and file
// hashes only: no chat content, no profile text (that lives in the person's
// own folder).
import { readFileSync } from "node:fs";

export interface PersonState {
  userId: string;
  /** The person's Start agent; absent before the first visit or after they deleted it. */
  agentId?: string;
  /** Where the agent and its files live (Personal project or private room). */
  projectId?: string;
  locale: string;
  timeZone: string;
  createdAt: number;
  /** News keys (`package/id`) the person opened or dismissed. */
  newsSeen: string[];
  /** When the What's new modal first offered each unseen key. */
  newsShownAt?: Record<string, number>;
  /** Keys a release wake already nudged about. */
  releaseWoken?: string[];
  /** Local week of the last weekly wake (see clock.ts). */
  lastWeek?: number;
  /** Weekly wakes sent so far; every fourth also tunes. */
  digests: number;
  /** Managed file → hash Polyth wrote last. */
  files: Record<string, string>;
  charterRevision?: number;
  /** The person deleted Start; it is not recreated until they ask. */
  declined?: true;
}

export interface SpaceState {
  people: Record<string, PersonState>;
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}
