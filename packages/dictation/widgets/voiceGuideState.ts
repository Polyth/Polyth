// What the Voice destination knows: the server's guide, what this device can
// do itself, and whether it may change the server's settings. Also the one way
// a choice is taken, shared by setup, first run and the role pages.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  languagesFromTags,
  type VoiceGuideView,
  type VoiceNeeds,
  type VoiceOffer,
} from "../src/browser.ts";
import {
  applyVoiceOffer,
  canConfigureVoice,
  loadVoiceGuide,
  readDeviceFacts,
  refreshVoiceGuide,
  suggestedNeeds,
  withAppliedVoices,
  type VoiceDeviceFacts,
} from "./voiceGuideClient.ts";
import { isPending } from "./voiceFacts.ts";
import { getVoicePrefs, setVoicePrefs, useVoicePrefs } from "./voice.tsx";
import { announceEngineChange, mirrorServerDictation } from "./voiceServerPrefs.ts";
import { getLocale } from "../../../apps/web/src/i18n/index.ts";

export const GUIDE_POLL_MS = 1500;

const NO_DEVICE: VoiceDeviceFacts = { deviceListening: "none", deviceVoices: [] };

const browserLanguages = (): readonly string[] =>
  typeof navigator === "undefined" ? [] : navigator.languages ?? [navigator.language];

/** The person's needs: their own answers, else a suggestion from their
 *  interface and browser languages. */
export function useVoiceNeeds(): VoiceNeeds {
  const prefs = useVoicePrefs();
  return suggestedNeeds(prefs, browserLanguages(), getLocale());
}

/** The full tag for a language ("uk" → "uk-UA"), when the browser names one. */
const fullTag = (language: string): string =>
  browserLanguages().find((tag) => languagesFromTags([tag])[0] === language && tag.includes("-")) ?? language;

export interface VoiceGuideState {
  view: VoiceGuideView | null;
  error: unknown;
  loading: boolean;
  device: VoiceDeviceFacts;
  /** Null until the server has answered. */
  configurable: boolean | null;
  reload(): void;
  /** Looks for a newer list now. */
  refresh(): Promise<void>;
  refreshing: boolean;
  refreshError: boolean;
  adopt(view: VoiceGuideView): void;
}

export function useVoiceGuide(mainLanguage: string): VoiceGuideState {
  const [view, setView] = useState<VoiceGuideView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [device, setDevice] = useState<VoiceDeviceFacts>(NO_DEVICE);
  const [configurable, setConfigurable] = useState<boolean | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const reload = useCallback(() => {
    setLoading(true);
    setError(null);
    void loadVoiceGuide().then(
      (next) => { if (alive.current) { setView(next); setLoading(false); } },
      (cause) => { if (alive.current) { setError(cause); setLoading(false); } },
    );
  }, []);

  useEffect(() => {
    reload();
    void canConfigureVoice().then((value) => { if (alive.current) setConfigurable(value); });
  }, [reload]);

  useEffect(() => {
    let live = true;
    void readDeviceFacts(typeof window === "undefined" ? undefined : window, fullTag(mainLanguage))
      .then((facts) => { if (live) setDevice(facts); }, () => {});
    return () => { live = false; };
  }, [mainLanguage]);

  // Downloads run on the server; look again while any is still coming.
  const pending = view?.downloads.some(isPending) ?? false;
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => {
      void loadVoiceGuide().then((next) => { if (alive.current) setView(next); }, () => {});
    }, GUIDE_POLL_MS);
    return () => clearInterval(timer);
  }, [pending]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshError(false);
    try {
      const next = await refreshVoiceGuide();
      if (alive.current) setView(next);
    } catch {
      if (alive.current) setRefreshError(true);
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }, []);

  return { view, error, loading, device, configurable, reload, refresh, refreshing, refreshError, adopt: setView };
}

/** Takes one choice and sets what follows from it on this device: the voice
 *  the person hears, or the engine the microphone uses. */
export async function takeOffer(input: {
  offer: VoiceOffer;
  languages: readonly string[];
  mainLanguage: string | undefined;
  key?: string;
  /** A region from the offer's own list; none reuses the other role's. */
  region?: string;
}): Promise<VoiceGuideView> {
  const { prefs, ...view } = await applyVoiceOffer({
    offer: input.offer.id,
    languages: input.languages,
    ...(input.key ? { key: input.key } : {}),
    ...(input.region ? { region: input.region } : {}),
  });
  if (input.offer.role === "speak") {
    if (prefs?.voiceByLanguage) setVoicePrefs(withAppliedVoices(getVoicePrefs(), prefs, input.mainLanguage));
  } else {
    await mirrorServerDictation();
    announceEngineChange();
  }
  return view;
}
