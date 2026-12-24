// How long a command may stay silent in the open Space (Settings →
// Permissions), for the running call's countdown. The server decides; until
// the answer is here, or without one, the ten-minute default is shown.
import { useEffect, useSyncExternalStore } from "react";
import {
  DEFAULT_TOOL_SILENCE_MINUTES, isToolSilenceMinutes, toolSilenceMinutesAt, type ToolSilenceLimit,
} from "@polyth/contracts";
import { sessionFetch } from "@polyth/session/web-api";
import { getSpacesState } from "./spaces.ts";

const DEFAULT: ToolSilenceLimit = { minutes: DEFAULT_TOOL_SILENCE_MINUTES };
/** Calls shown together share one answer; while one runs, a change made
 *  meanwhile is noticed within a minute. */
const FRESH_MS = 5_000;
const REREAD_MS = 60_000;

let current: { spaceId: string | null; at: number; setting: ToolSilenceLimit } | undefined;
let loading: { spaceId: string | null } | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const openSpace = () => getSpacesState().activeSpaceId;

const normalize = (raw: unknown): ToolSilenceLimit => {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (!isToolSilenceMinutes(value.minutes)) return DEFAULT;
  const earlier = Array.isArray(value.earlier)
    ? (value.earlier as NonNullable<ToolSilenceLimit["earlier"]>).filter((entry) => isToolSilenceMinutes(entry?.minutes) && typeof entry.until === "number")
    : [];
  return {
    minutes: value.minutes,
    ...(earlier.length ? { earlier } : {}),
  };
};

/** Take a server answer; one asked for in another Space is dropped. */
export function publishToolSilence(raw: unknown, spaceId = openSpace()): void {
  if (spaceId !== openSpace()) return;
  current = { spaceId, at: Date.now(), setting: normalize(raw) };
  for (const listener of listeners) listener();
}

function load(): void {
  const spaceId = openSpace();
  if (loading?.spaceId === spaceId) return;
  if (current?.spaceId === spaceId && Date.now() - current.at < FRESH_MS) return;
  const request = { spaceId };
  loading = request;
  sessionFetch<unknown>("/api/permissions/tool-silence")
    .then((raw) => publishToolSilence(raw, spaceId))
    .catch(() => { /* the last answer, or the default, stays shown */ })
    .finally(() => { if (loading === request) loading = undefined; });
}

const read = (): ToolSilenceLimit => current && current.spaceId === openSpace() ? current.setting : DEFAULT;

/** The open Space's limit, kept current while `active`. */
export function useToolSilence(active: boolean): ToolSilenceLimit {
  useEffect(() => {
    if (!active) return;
    load();
    const timer = window.setInterval(load, REREAD_MS);
    return () => window.clearInterval(timer);
  }, [active]);
  return useSyncExternalStore(subscribe, read, read);
}

/** The limit of a silence that began at `since`, as the server applies it. */
export const toolSilenceLimitMs = (setting: ToolSilenceLimit, since: number): number =>
  toolSilenceMinutesAt(setting, since) * 60_000;

export function resetToolSilenceForTest(): void {
  current = undefined;
  loading = undefined;
}
