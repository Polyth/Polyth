// Relay UI preference: whether a Relay hand-over shows as a divider in the
// chat timeline. A pure per-person UI preference (never chat history). Local
// cache + subscription; the host mirrors it through the account settings
// transport via `host.preferences.register` (see index/runtime registration).
import { useSyncExternalStore } from "react";
import { sharedPageState } from "./sharedPageState.ts";

const RELAY_PREFS_KEY = "polyth.relayPrefs";
export const RELAY_PREFS_ID = "package.harness-runtime.relay";

interface RelayPrefs {
  /** Show "Relay moved this chat to …" in the timeline. Default off. */
  showHandovers: boolean;
}
const DEFAULT_RELAY_PREFS: RelayPrefs = { showHandovers: false };

const sanitize = (value: unknown): RelayPrefs => {
  const raw = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown; } catch { return undefined; } })() : value;
  return { showHandovers: typeof raw === "object" && raw !== null && (raw as { showHandovers?: unknown }).showHandovers === true };
};

const readLocal = (): RelayPrefs => {
  try { return typeof localStorage === "undefined" ? DEFAULT_RELAY_PREFS : sanitize(localStorage.getItem(RELAY_PREFS_KEY)); } catch { return DEFAULT_RELAY_PREFS; }
};

// The Relay package's card switches this through its own bundled copy of the
// module; the timeline and the account sync read harness-runtime's. One store.
const state = sharedPageState("polyth.harness-runtime.relay-prefs", () => ({ prefs: readLocal(), listeners: new Set<() => void>() }));

export const getRelayPrefs = (): RelayPrefs => state.prefs;

export function replaceRelayPrefs(value: unknown): void {
  const next = sanitize(value);
  if (next.showHandovers === state.prefs.showHandovers) return;
  state.prefs = next;
  try { localStorage.setItem(RELAY_PREFS_KEY, JSON.stringify(state.prefs)); } catch { /* storage unavailable: the synced copy stays authoritative */ }
  for (const listener of [...state.listeners]) listener();
}

export const subscribeRelayPrefs = (listener: () => void): (() => void) => {
  state.listeners.add(listener);
  return () => { state.listeners.delete(listener); };
};

export const useRelayPrefs = (): RelayPrefs => useSyncExternalStore(subscribeRelayPrefs, getRelayPrefs, getRelayPrefs);
