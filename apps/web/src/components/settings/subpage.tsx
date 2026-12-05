// A Settings page that shows its own sub-views (Voice: a role, Engines…)
// registers the current one here. On a phone the Settings header then names
// the way back and the view's title, so the page draws neither itself.

import { createContext, useContext, useEffect, useRef } from "react";

export interface SettingsSubpage {
  /** The sub-view's title, shown in the phone header. */
  title: string;
  /** Where Back leads, in words (the page's own landing). */
  backLabel: string;
  onBack(): void;
}

export interface SettingsSubpageHost {
  /** Whether the host draws the registration (the phone header). */
  shown: boolean;
  set(sub: SettingsSubpage | null): void;
}

export const SettingsSubpageContext = createContext<SettingsSubpageHost | null>(null);

/** Registers `sub` while mounted; clears it on unmount or when `sub` becomes
 *  null. Returns true when the phone header shows it, so the page can leave its
 *  in-page back link and heading out; false elsewhere (desktop, no Settings). */
export function useSettingsSubpage(sub: SettingsSubpage | null): boolean {
  const host = useContext(SettingsSubpageContext);
  const back = useRef(sub?.onBack);
  back.current = sub?.onBack;
  const title = sub?.title;
  const backLabel = sub?.backLabel;
  const active = sub !== null;
  const set = host?.set;
  useEffect(() => {
    if (!set) return undefined;
    if (!active || title === undefined || backLabel === undefined) {
      set(null);
      return undefined;
    }
    set({ title, backLabel, onBack: () => back.current?.() });
    return () => set(null);
  }, [set, active, title, backLabel]);
  return Boolean(host?.shown && active);
}
