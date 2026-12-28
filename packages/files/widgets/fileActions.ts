/** The host's slot renderer for editor panes. Their provider registers when its
 *  module loads, before a host is there to hand it over. */
import { useSyncExternalStore } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";

type Slot = WebPackageHost["ui"]["Slot"];

let slot: Slot | null = null;
const listeners = new Set<() => void>();

const set = (next: Slot | null): void => {
  slot = next;
  for (const listener of [...listeners]) listener();
};

export function bindFileActions(next: Slot): () => void {
  set(next);
  return () => { if (slot === next) set(null); };
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const useFileActionsSlot = (): Slot | null => useSyncExternalStore(subscribe, () => slot, () => null);
