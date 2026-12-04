// The voice guide: from what a person needs (languages, where their voice may
// be processed, speed or accuracy) and what this installation has (a local
// runtime, memory, keys already typed, models already installed) to a ranked
// list of offers with the reasons and the steps still missing. Pure and
// browser-safe: the settings page, the first-run sheet and the server all get
// the same answer from the same inputs.

import type { VoiceIssue } from "./voiceHealth.ts";

export type { VoiceIssue };
import {
  languageFit,
  primaryLanguage,
  type VoiceCatalog,
  type VoiceGrade,
  type VoiceOffer,
  type VoiceRole,
} from "./voiceCatalog.ts";

/** Where a person lets their voice be processed. */
export type VoicePrivacyChoice = "computer" | "free" | "best";
export type VoicePriority = "speed" | "balanced" | "accuracy";

export interface VoiceNeeds {
  /** Primary subtags in order of use; the first is the main language. */
  languages: readonly string[];
  /** The person switches language in the middle of speech. */
  mixed: boolean;
  privacy: VoicePrivacyChoice;
  priority: VoicePriority;
}

export interface VoiceEnvironment {
  /** The local speech runtime on the computer Polyth runs on. */
  runtime: "ready" | "available" | "unsupported";
  /** Memory of that computer, when known. */
  memoryMb?: number;
  /** Ids of offers whose key is already here (typed earlier or in the
   *  server's environment). The server decides: a key typed for one endpoint
   *  does not count for another that shares its slot. */
  keyed: readonly string[];
  installedModels: readonly string[];
  installedVoices: readonly string[];
  /** This device's own recognizer: on the device, through its vendor's cloud, or none. */
  deviceListening: "device" | "cloud" | "none";
  /** Languages (primary subtags) this device has voices for. */
  deviceVoices: readonly string[];
  /** How good this device's best voice for a language is, where it is known
   *  (3 natural, 2 enhanced, 1 standard). */
  deviceVoiceGrades?: Readonly<Record<string, VoiceGrade>>;
  /** The service region the server holds for each role, where it holds one. */
  regions?: VoiceRegions;
}

/** Whether the server holds a usable region for each role. The region's name
 *  stays on the server: it is part of an endpoint, and a paired device reads
 *  this. */
export type VoiceRegions = Readonly<Partial<Record<VoiceRole, boolean>>>;

export type VoiceStep =
  | { kind: "runtime" }
  | { kind: "download"; bytes: number }
  | { kind: "key"; url: string }
  /** `default` is the offer's own suggestion. `sameAsOther` says the server
   *  already holds a region for the other role, which applying without a
   *  region reuses. */
  | { kind: "region"; options: readonly string[]; default?: string; sameAsOther?: boolean };

export type VoiceReason =
  | "private"
  | "free"
  | "free-tier"
  | "strong-language"
  | "all-languages"
  | "mixed"
  | "live"
  | "fast"
  | "accurate"
  | "ready";

export type VoiceGap =
  | { kind: "language"; language: string }
  | { kind: "weak-language"; language: string }
  | { kind: "one-language" }
  | { kind: "no-mixing" }
  | { kind: "not-live" };

export interface VoicePick {
  offer: VoiceOffer;
  score: number;
  /** The offer's quality for these needs: its own grade, or for the device's
   *  voices the grade of the voice this device actually has. */
  quality: VoiceGrade;
  /** Usable now, with no step left. */
  ready: boolean;
  steps: VoiceStep[];
  reasons: VoiceReason[];
  gaps: VoiceGap[];
}

export interface VoicePlan {
  /** Ranked; the first is the recommendation. */
  listen: VoicePick[];
  speak: VoicePick[];
}

// What the server tells a browser about the guide (`GET /api/voice/guide`).
// It names no endpoint, key variable or key, so a paired device may read it.

export interface VoiceGuideDownload {
  kind: "runtime" | "model" | "voice";
  id: string;
  state: string;
  downloadedBytes: number;
  totalBytes: number;
  error?: string;
}

export interface VoiceGuideView {
  catalog: VoiceCatalog;
  source: "bundled" | "updated";
  checkedAt: number | null;
  environment: {
    runtime: "ready" | "available" | "unsupported";
    memoryMb: number;
    keyed: string[];
    installedModels: string[];
    installedVoices: string[];
    regions?: VoiceRegions;
  };
  /** What is in use. `listen` is the offer the server's recognition matches,
   *  or null where it was set by hand; `listenLabel` names the engine either
   *  way and `listenReady` says whether it can hear right now (its key is
   *  here, its model is installed). `speakServer` is the offer the server
   *  voice matches: which voice a person hears is their own preference, known
   *  to the browser. */
  selection: {
    listen: string | null;
    listenLabel: string;
    listenReady: boolean;
    /** Why the chosen engine cannot work now, when that is known. */
    listenIssue?: VoiceIssue;
    speakIssue?: VoiceIssue;
    /** Words appear while the person speaks; false: they appear after they stop. */
    listenLive: boolean;
    speakServer: string | null;
  };
  /** Only what is being fetched or failed; nothing here means nothing is pending. */
  downloads: VoiceGuideDownload[];
}

/** What is counted: the vendor's credits (ElevenLabs counts characters as
 *  them), US dollars, or hours of audio. */
export type VoiceUsageUnit = "credits" | "usd" | "hours";

/** `GET /api/voice/guide/usage?vendor=<id>`: numbers the vendor's own API
 *  reported and nothing else of its answer. Times are epoch milliseconds.
 *  `none`: this build or this key cannot tell. */
export type VoiceUsageView =
  | {
    vendor: string;
    state: "ok";
    /** A standing allowance, money left, or money spent this calendar month. */
    kind: "allowance" | "balance" | "spend";
    used?: number;
    limit?: number;
    remaining?: number;
    unit: VoiceUsageUnit;
    resetsAt?: number;
    fetchedAt: number;
  }
  | { vendor: string; state: "none" | "no-key" | "failed" };

/** What the browser should set for the person after a speak offer is applied:
 *  the voice for each language it was taken for (primary subtag). */
export interface VoiceGuidePrefs {
  voiceByLanguage?: Record<string, { engine: "browser" | "local" | "server"; lang: string; localVoice?: string }>;
}

/** How a conversation feels with a pair of picks: `fluid` when words appear
 *  while spoken and the reply starts before it is finished, `turns` otherwise. */
export type ConversationFeel = "fluid" | "turns" | "none";

export const DEFAULT_VOICE_NEEDS: VoiceNeeds = {
  languages: ["en"],
  mixed: false,
  privacy: "free",
  priority: "balanced",
};

const PRIVACY: readonly VoicePrivacyChoice[] = ["computer", "free", "best"];
const PRIORITY: readonly VoicePriority[] = ["speed", "balanced", "accuracy"];
const MAX_LANGUAGES = 8;

/** Languages a browser reports ("uk-UA", "en-US", "en") as primary subtags. */
export function languagesFromTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  for (const tag of tags) {
    const lang = primaryLanguage(tag);
    if (lang && !out.includes(lang)) out.push(lang);
    if (out.length === MAX_LANGUAGES) break;
  }
  return out;
}

/** Reads stored needs; anything unusable falls back field by field. */
export function parseVoiceNeeds(input: unknown, fallbackLanguages: readonly string[] = []): VoiceNeeds {
  const source = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const stored = Array.isArray(source.languages)
    ? languagesFromTags(source.languages.filter((entry): entry is string => typeof entry === "string"))
    : [];
  const fallback = languagesFromTags(fallbackLanguages);
  const languages = stored.length > 0 ? stored : fallback.length > 0 ? fallback : [...DEFAULT_VOICE_NEEDS.languages];
  return {
    languages,
    mixed: source.mixed === true && languages.length > 1,
    privacy: PRIVACY.includes(source.privacy as VoicePrivacyChoice) ? (source.privacy as VoicePrivacyChoice) : DEFAULT_VOICE_NEEDS.privacy,
    priority: PRIORITY.includes(source.priority as VoicePriority) ? (source.priority as VoicePriority) : DEFAULT_VOICE_NEEDS.priority,
  };
}

/** Whether a person's privacy choice lets this offer be used at all. */
function allowed(offer: VoiceOffer, needs: VoiceNeeds, env: VoiceEnvironment): boolean {
  if (offer.status === "retired") return false;
  if (offer.placement === "computer") {
    if (env.runtime === "unsupported" && usesRuntime(offer)) return false;
    const memory = offer.needs.memoryMb;
    if (memory !== undefined && env.memoryMb !== undefined && memory > env.memoryMb * 0.6) return false;
  }
  if (offer.placement === "device") {
    if (offer.role === "listen" && env.deviceListening === "none") return false;
    if (offer.role === "speak" && env.deviceVoices.length === 0) return false;
  }
  switch (needs.privacy) {
    case "computer":
      if (offer.placement === "cloud") return false;
      // A device recognizer that sends audio to its vendor is not "this computer".
      return !(offer.placement === "device" && offer.role === "listen" && env.deviceListening !== "device");
    case "free":
      return offer.cost.kind !== "paid";
    case "best":
      return true;
  }
}

/** A local model or built-in voice runs in the speech runtime; a server the
 *  person runs themselves (a loopback endpoint) does not. */
function usesRuntime(offer: VoiceOffer): boolean {
  return offer.apply.kind === "listen" ? offer.apply.localModel !== undefined : offer.apply.engine === "local";
}

/** Asked for while the server holds no region the offer can use for its role. */
function regionStep(offer: VoiceOffer, held: VoiceRegions): VoiceStep | undefined {
  const region = offer.needs.region;
  if (!region || held[offer.role]) return undefined;
  return {
    kind: "region",
    options: region.options,
    ...(region.default ? { default: region.default } : {}),
    ...(held[offer.role === "listen" ? "speak" : "listen"] ? { sameAsOther: true } : {}),
  };
}

function stepsFor(offer: VoiceOffer, needs: VoiceNeeds, env: VoiceEnvironment): VoiceStep[] {
  const steps: VoiceStep[] = [];
  if (usesRuntime(offer) && env.runtime !== "ready") steps.push({ kind: "runtime" });
  const bytes = offer.needs.downloadBytes ?? 0;
  if (offer.apply.kind === "listen") {
    const model = offer.apply.localModel;
    if (model && !env.installedModels.includes(model)) steps.push({ kind: "download", bytes });
  } else if (offer.apply.engine === "local") {
    const voices = offer.apply.localVoices ?? {};
    const missing = new Set<string>();
    for (const language of needs.languages) {
      const voice = voices[language];
      if (voice && !env.installedVoices.includes(voice)) missing.add(voice);
    }
    if (missing.size > 0) steps.push({ kind: "download", bytes: bytes * missing.size });
  }
  const key = offer.needs.key;
  if (key && !env.keyed.includes(offer.id)) steps.push({ kind: "key", url: key.url });
  const region = regionStep(offer, env.regions ?? {});
  if (region) steps.push(region);
  return steps;
}

/** Device offers depend on the device, not on the list: a recognizer or a
 *  voice exists only for the languages this device has. */
function fitOnDevice(offer: VoiceOffer, language: string, env: VoiceEnvironment): 0 | 1 | 2 | 3 {
  const fit = languageFit(offer, language);
  if (offer.placement !== "device" || offer.role !== "speak") return fit;
  return env.deviceVoices.includes(language) ? fit : 0;
}

function evaluate(offer: VoiceOffer, needs: VoiceNeeds, env: VoiceEnvironment): VoicePick | null {
  if (!allowed(offer, needs, env)) return null;
  const main = needs.languages[0];
  if (!main) return null;
  const mainFit = fitOnDevice(offer, main, env);
  if (mainFit === 0) return null;

  const gaps: VoiceGap[] = [];
  const reasons: VoiceReason[] = [];
  let worst: number = mainFit;
  let allStrong = mainFit === 3;
  if (mainFit === 1) gaps.push({ kind: "weak-language", language: main });
  for (const language of needs.languages.slice(1)) {
    const fit = fitOnDevice(offer, language, env);
    worst = Math.min(worst, fit);
    allStrong = allStrong && fit === 3;
    if (fit === 0) gaps.push({ kind: "language", language });
    else if (fit === 1) gaps.push({ kind: "weak-language", language });
  }
  const several = needs.languages.length > 1;
  const listening = offer.role === "listen";
  // A recognizer hears one stream and must find the language itself; a reply
  // is read sentence by sentence, each by the voice for its language.
  const oneLanguage = listening && several && !offer.autoLanguage;
  if (oneLanguage) gaps.push({ kind: "one-language" });
  if (listening && needs.mixed && !offer.mixed) gaps.push({ kind: "no-mixing" });
  if (listening && !offer.live) gaps.push({ kind: "not-live" });
  const quality = offer.placement === "device" && !listening ? env.deviceVoiceGrades?.[main] ?? offer.quality : offer.quality;

  const steps = stepsFor(offer, needs, env);
  const ready = steps.length === 0;

  // Language comes first: an engine that hears the person badly is wrong
  // however fast, free or private it is.
  let score = mainFit * 30 + (several ? worst * 12 : 0);
  const weights = needs.priority === "speed" ? { speed: 12, quality: 6 }
    : needs.priority === "accuracy" ? { speed: 5, quality: 13 }
    : { speed: 8, quality: 10 };
  score += offer.speed * weights.speed + quality * weights.quality * (needs.privacy === "best" ? 1.4 : 1);
  if (offer.live) score += listening ? 8 : 5;
  if (listening && several) score += oneLanguage ? -14 : 10;
  if (listening && needs.mixed) score += offer.mixed ? 12 : -10;
  for (const gap of gaps) if (gap.kind === "language") score -= 25;

  if (needs.privacy !== "best") {
    // "Free" means not paying later either: a service that is only free to
    // start stays in the list as an alternative and does not lead it.
    score += offer.cost.kind === "free" ? 10 : offer.cost.kind === "free-tier" ? 7 : offer.cost.kind === "credit" ? -30 : 0;
  }
  const stays = offer.placement === "computer" || (offer.placement === "device" && (offer.role === "speak" || env.deviceListening === "device"));
  // Between otherwise equal choices the one that keeps the voice at home wins.
  if (stays) score += needs.privacy === "best" ? 1 : 4;
  if (offer.privacy.trains === "yes") score -= 6;
  if (offer.privacy.keeps === "stored") score -= 2;
  if (offer.status === "recommended") score += 5;

  if (ready) score += 6;
  for (const step of steps) {
    if (step.kind === "key") score -= 4;
    if (step.kind === "runtime") score -= 1;
    if (step.kind === "download") score -= Math.min(5, 1 + step.bytes / 300_000_000);
  }

  if (stays) reasons.push("private");
  if (offer.cost.kind === "free") reasons.push("free");
  if (offer.cost.kind === "free-tier") reasons.push("free-tier");
  if (several && worst >= 2 && !oneLanguage) reasons.push("all-languages");
  else if (allStrong) reasons.push("strong-language");
  if (needs.mixed && offer.mixed) reasons.push("mixed");
  if (offer.live) reasons.push("live");
  if (offer.speed === 3) reasons.push("fast");
  if (quality === 3) reasons.push("accurate");
  if (ready) reasons.push("ready");

  return { offer, score: Math.round(score * 10) / 10, quality, ready, steps, reasons, gaps };
}

function rank(catalog: VoiceCatalog, role: VoiceRole, needs: VoiceNeeds, env: VoiceEnvironment): VoicePick[] {
  const picks: VoicePick[] = [];
  for (const offer of catalog.offers) {
    if (offer.role !== role) continue;
    const pick = evaluate(offer, needs, env);
    if (pick) picks.push(pick);
  }
  // A stable order for equal scores, so two devices never disagree.
  return picks.sort((a, b) => b.score - a.score || a.offer.id.localeCompare(b.offer.id));
}

export function recommendVoice(catalog: VoiceCatalog, needs: VoiceNeeds, env: VoiceEnvironment): VoicePlan {
  return { listen: rank(catalog, "listen", needs, env), speak: rank(catalog, "speak", needs, env) };
}

/** The voice for one of the person's languages. */
export interface SpeechPlanEntry {
  language: string;
  pick: VoicePick;
}

/** Whether one voice of this offer can read `language` next to another:
 *  a model that reads several, or a built-in voice of its own for it. */
function readsToo(offer: VoiceOffer, language: string): boolean {
  if (offer.apply.kind !== "speak" || languageFit(offer, language) < 2) return false;
  if (offer.autoLanguage) return true;
  return offer.apply.engine === "local" ? offer.apply.localVoices?.[language] !== undefined : offer.apply.engine === "browser";
}

/**
 * A voice for each language the person reads replies in. The main language
 * gets the recommendation; another language keeps that same choice when it
 * reads the language well, and otherwise gets its own. The server holds one
 * service voice, so a second language never adds a second service.
 */
export function planSpeech(catalog: VoiceCatalog, needs: VoiceNeeds, env: VoiceEnvironment): SpeechPlanEntry[] {
  const entries: SpeechPlanEntry[] = [];
  // The main voice is chosen for all the person's languages together, so one
  // that reads them all is preferred to the best for the first language alone.
  const main = rank(catalog, "speak", { ...needs, mixed: false }, env)[0];
  let service = main?.offer.placement === "cloud" ? main.offer.id : undefined;
  for (const language of needs.languages) {
    const picks = rank(catalog, "speak", { ...needs, languages: [language], mixed: false }, env)
      .filter((pick) => pick.offer.placement !== "cloud" || service === undefined || pick.offer.id === service);
    const best = picks[0];
    if (!best) continue;
    const same = main && readsToo(main.offer, language) ? picks.find((pick) => pick.offer.id === main.offer.id) : undefined;
    // One voice for everything is simpler to live with: the main voice keeps
    // a language it reads unless another is a better grade of voice.
    const pick = same && same.quality >= best.quality ? same : best;
    if (pick.offer.placement === "cloud") service ??= pick.offer.id;
    entries.push({ language, pick });
  }
  return entries;
}

export function conversationFeel(listen: VoicePick | undefined, speak: VoicePick | undefined): ConversationFeel {
  if (!listen || !speak) return "none";
  return listen.offer.live && (speak.offer.live || speak.offer.placement !== "cloud") ? "fluid" : "turns";
}

/** The offer a saved selection corresponds to, so the page can say which one
 *  is in use; a hand-made configuration matches none. */
export function matchListenOffer(
  catalog: VoiceCatalog,
  selection: { provider: string; model?: string; baseUrl?: string; localModel?: string },
): VoiceOffer | undefined {
  let base = selection.baseUrl ?? "";
  while (base.endsWith("/")) base = base.slice(0, -1);
  let loose: VoiceOffer | undefined;
  for (const offer of catalog.offers) {
    const apply = offer.apply;
    if (apply.kind !== "listen" || apply.provider !== selection.provider) continue;
    if (apply.baseUrl !== undefined && apply.baseUrl !== base) continue;
    if (apply.localModel !== undefined && apply.localModel !== selection.localModel) continue;
    if (apply.model !== undefined && apply.model === selection.model) return offer;
    if (apply.model === undefined || !selection.model) loose ??= offer;
  }
  return loose;
}
