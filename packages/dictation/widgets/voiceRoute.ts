// Which view of Settings → Voice is open. A settings target names it by
// `sectionId` (a view, or another package's part) or by the item it points at,
// so older deep links land where their setting now lives.

import type { SettingsNavigationTarget } from "@polyth/web-sdk";

export type EngineTabId = "listening" | "voice" | "routing" | "keys";

export type VoiceRoute =
  | { view: "landing" }
  | { view: "setup" }
  | { view: "languages" }
  | { view: "listening" }
  /** The speech models on the server's computer, under Listening. */
  | { view: "models" }
  | { view: "voice" }
  | { view: "engines"; tab: EngineTabId }
  | { view: "section"; id: string };

/** A part of this destination another package contributes. */
export interface VoiceSection {
  id: string;
  label: string;
}

const ITEM_ROUTES: Readonly<Record<string, VoiceRoute>> = {
  "voice.dictation": { view: "listening" },
  "voice.spoken-punctuation": { view: "listening" },
  "voice.on-device": { view: "listening" },
  "voice.pitch": { view: "voice" },
  "voice.volume": { view: "voice" },
  "voice.languages": { view: "landing" },
  "voice.dictation-mode": { view: "landing" },
  "voice.speed": { view: "landing" },
  "voice.summarize": { view: "landing" },
  "voice.dictation-provider": { view: "engines", tab: "listening" },
  "voice.server": { view: "engines", tab: "listening" },
  "voice.dictation-key": { view: "engines", tab: "listening" },
  "voice.local-runtime": { view: "engines", tab: "listening" },
  "voice.local-model": { view: "engines", tab: "listening" },
  "voice.ttsEngine": { view: "engines", tab: "voice" },
  "voice.ttsProvider": { view: "engines", tab: "voice" },
  "voice.local-speaker": { view: "engines", tab: "voice" },
  "voice.listening": { view: "listening" },
  "voice.models": { view: "models" },
  "voice.engines": { view: "engines", tab: "listening" },
  "voice.engines.listening": { view: "engines", tab: "listening" },
  "voice.engines.voice": { view: "engines", tab: "voice" },
  "voice.engines.routing": { view: "engines", tab: "routing" },
  "voice.engines.keys": { view: "engines", tab: "keys" },
};

export function routeFromTarget(target: SettingsNavigationTarget | undefined, sectionIds: readonly string[] = []): VoiceRoute {
  const section = target?.sectionId;
  const item = target?.itemId ? ITEM_ROUTES[target.itemId] : undefined;
  if (section) {
    if (section === "landing" || section === "setup" || section === "languages" || section === "listening" || section === "voice" || section === "models") {
      return { view: section };
    }
    if (section === "engines") return item?.view === "engines" ? item : { view: "engines", tab: "listening" };
    if (sectionIds.includes(section)) return { view: "section", id: section };
  }
  return item ?? { view: "landing" };
}
