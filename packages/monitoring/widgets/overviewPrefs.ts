// How the all-servers overview looks on this device: a view preference, never part of any history.
import { useSyncExternalStore } from "react";

export interface OverviewPrefs {
  /** `problems`: servers that need a look first. `name`: alphabetical. */
  sort: "problems" | "name";
  /** The last hour of load next to each server. */
  sparkline: boolean;
  /** The one-line answer above the list ("All good", "2 need a look"). */
  summary: boolean;
}

const KEY = "polyth.monitoring.overview";
export const DEFAULT_OVERVIEW_PREFS: Readonly<OverviewPrefs> = { sort: "problems", sparkline: true, summary: true };

/** Anything stored by an older version or by hand becomes a whole, valid value. */
export function overviewPrefsOf(raw: unknown): OverviewPrefs {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    sort: value.sort === "name" ? "name" : "problems",
    sparkline: typeof value.sparkline === "boolean" ? value.sparkline : DEFAULT_OVERVIEW_PREFS.sparkline,
    summary: typeof value.summary === "boolean" ? value.summary : DEFAULT_OVERVIEW_PREFS.summary,
  };
}

const read = (): OverviewPrefs => {
  try { return overviewPrefsOf(JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "null")); } catch { return { ...DEFAULT_OVERVIEW_PREFS }; }
};

let prefs: OverviewPrefs | undefined;
const listeners = new Set<() => void>();
const current = (): OverviewPrefs => (prefs ??= read());

export function setOverviewPrefs(patch: Partial<OverviewPrefs>): void {
  prefs = overviewPrefsOf({ ...current(), ...patch });
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(prefs)); } catch { /* private mode: this session only */ }
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useOverviewPrefs = (): OverviewPrefs => useSyncExternalStore(subscribe, current, current);
