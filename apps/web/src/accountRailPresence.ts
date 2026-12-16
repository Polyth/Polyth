// Whether the account menu is drawn as a rail item (`shell.account`,
// ShellDock.tsx). Counted from the mounted item rather than read from the
// layout: a rail the window does not draw (a collapsed navigator, a tablet
// without the launcher strip) mounts nothing, so the account's own home (the
// bar, a column foot) shows it instead and the menu is never out of reach.
import { useSyncExternalStore } from "react";

/** The account menu's rail widget. */
export const ACCOUNT_WIDGET_ID = "shell.account";
/** Its drag id in the rails (railPlacement.ts `widget:<instanceId>`). */
export const ACCOUNT_RAIL_ITEM_ID = `widget:${ACCOUNT_WIDGET_ID}`;

let mounted = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** Mark one drawn rail account; the returned function unmarks it. */
export function markAccountInRail(): () => void {
  mounted += 1;
  emit();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    mounted -= 1;
    emit();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const drawn = (): boolean => mounted > 0;

export function useAccountInRail(): boolean {
  return useSyncExternalStore(subscribe, drawn, () => false);
}
