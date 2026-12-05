// Browser side of the voice guide: read what the server has, add what only
// this device knows (its own recognizer and voices), and turn a person's
// needs into a plan. The settings page and the first-run entry share it, so
// both always recommend the same thing.

import {
  DEFAULT_VOICE_NEEDS,
  languagesFromTags,
  onDeviceSpeechAvailability,
  recognitionCtor,
  planSpeech,
  rankVoices,
  recommendVoice,
  voiceTier,
  type SpeechPlanEntry,
  type VoiceEnvironment,
  type VoiceGrade,
  type VoiceLike,
  type VoiceGuidePrefs,
  type VoiceGuideView,
  type VoiceNeeds,
  type VoicePick,
  type VoicePlan,
  type VoicePrefs,
  type VoiceUsageView,
} from "../src/browser.ts";

/** What only the device holding the microphone and the speaker can tell. */
export type VoiceDeviceFacts = Pick<VoiceEnvironment, "deviceListening" | "deviceVoices" | "deviceVoiceGrades">;

export class VoiceGuideError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "VoiceGuideError";
    this.status = status;
    this.code = code;
  }
}

type FetchFn = typeof fetch;

async function call<T>(fetchFn: FetchFn, path: string, init?: RequestInit): Promise<T> {
  const response = await fetchFn(path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { message?: string; error?: string };
    throw new VoiceGuideError(response.status, body.error ?? "failed", body.message ?? `HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export const loadVoiceGuide = (fetchFn: FetchFn = fetch): Promise<VoiceGuideView> =>
  call<VoiceGuideView>(fetchFn, "/api/voice/guide");

/** Looks for a newer list of choices now. */
export const refreshVoiceGuide = (fetchFn: FetchFn = fetch): Promise<VoiceGuideView> =>
  call<VoiceGuideView>(fetchFn, "/api/voice/guide/refresh", post({}));

/** What is left of a vendor's allowance, as far as its API tells. Only the
 *  server's own screen may ask; the server asks the vendor at most once in ten
 *  minutes. */
export const loadVoiceUsage = (vendor: string, fetchFn: FetchFn = fetch): Promise<VoiceUsageView> =>
  call<VoiceUsageView>(fetchFn, `/api/voice/guide/usage?vendor=${encodeURIComponent(vendor)}`);

/** Takes one choice. `key` is sent once and never comes back; `region` only for
 *  a choice that asks for one. The answer carries the preferences to set for
 *  the person (which voice they hear). */
export const applyVoiceOffer = (
  input: { offer: string; languages: readonly string[]; key?: string; region?: string },
  fetchFn: FetchFn = fetch,
): Promise<VoiceGuideView & { prefs: VoiceGuidePrefs }> =>
  call<VoiceGuideView & { prefs: VoiceGuidePrefs }>(fetchFn, "/api/voice/guide/apply", post({
    offer: input.offer,
    languages: input.languages,
    ...(input.key ? { key: input.key } : {}),
    ...(input.region ? { region: input.region } : {}),
  }));

/** Asks the server to try the configured key and endpoint without spending
 *  anything (a model list, never audio). The answer is the guide, whose
 *  selection then carries `listenIssue` / `speakIssue` if the try failed. */
export const checkVoiceRole = (role: "listen" | "speak", fetchFn: FetchFn = fetch): Promise<VoiceGuideView> =>
  call<VoiceGuideView>(fetchFn, "/api/voice/guide/check", post({ role }));

/** Whether this device may change the server's voice settings. A paired
 *  device without full access may not; it reads the guide and nothing more. */
export async function canConfigureVoice(fetchFn: FetchFn = fetch): Promise<boolean> {
  try {
    const response = await fetchFn("/api/settings/voice");
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

interface SynthesisLike {
  getVoices(): readonly VoiceLike[];
  addEventListener?(type: "voiceschanged", listener: () => void, options?: { once?: boolean }): void;
}

const TIER_GRADE = { natural: 3, enhanced: 2, standard: 1 } as const;

/** The device's own voices, per language with the grade of the best one.
 *  A voice the browser fetches from its vendor is not this device's: the text
 *  would leave it. Browsers fill the list late; wait briefly, never for long. */
async function deviceVoices(w: unknown, waitMs: number): Promise<Pick<VoiceDeviceFacts, "deviceVoices" | "deviceVoiceGrades">> {
  const synthesis = (w as { speechSynthesis?: SynthesisLike } | undefined)?.speechSynthesis;
  if (!synthesis || typeof synthesis.getVoices !== "function") return { deviceVoices: [], deviceVoiceGrades: {} };
  let voices = synthesis.getVoices();
  if (voices.length === 0 && typeof synthesis.addEventListener === "function" && waitMs > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      synthesis.addEventListener?.("voiceschanged", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
    voices = synthesis.getVoices();
  }
  const own = voices.filter((voice) => voice.localService !== false);
  const languages = languagesFromTags(own.map((voice) => voice.lang));
  const grades: Record<string, VoiceGrade> = {};
  for (const language of languages) {
    const best = rankVoices(own, language)[0];
    if (best) grades[language] = TIER_GRADE[voiceTier(best)];
  }
  return { deviceVoices: languages, deviceVoiceGrades: grades };
}

/** Reads this device's recognizer and voices. `language` is the person's main
 *  language as a full tag ("uk-UA"): on-device recognition is per language. */
export async function readDeviceFacts(w: unknown, language: string, options: { waitMs?: number } = {}): Promise<VoiceDeviceFacts> {
  const voices = await deviceVoices(w, options.waitMs ?? 400);
  if (!recognitionCtor(w)) return { deviceListening: "none", ...voices };
  const onDevice = await onDeviceSpeechAvailability(w, language);
  return { deviceListening: onDevice === "available" ? "device" : "cloud", ...voices };
}

const voiceEnvironment = (view: VoiceGuideView, device: VoiceDeviceFacts): VoiceEnvironment => ({
  ...view.environment,
  ...device,
});

export const planVoice = (view: VoiceGuideView, needs: VoiceNeeds, device: VoiceDeviceFacts): VoicePlan =>
  recommendVoice(view.catalog, needs, voiceEnvironment(view, device));

/** A voice for each of the person's languages. */
export const planVoices = (view: VoiceGuideView, needs: VoiceNeeds, device: VoiceDeviceFacts): SpeechPlanEntry[] =>
  planSpeech(view.catalog, needs, voiceEnvironment(view, device));

/** The needs to start from: what the person answered before, otherwise the
 *  languages their browser lists, with the interface language first. */
export function suggestedNeeds(prefs: Pick<VoicePrefs, "needs">, browserLanguages: readonly string[], uiLanguage?: string): VoiceNeeds {
  if (prefs.needs) return prefs.needs;
  const languages = languagesFromTags([...(uiLanguage ? [uiLanguage] : []), ...browserLanguages]);
  return { ...DEFAULT_VOICE_NEEDS, languages: languages.length > 0 ? languages : [...DEFAULT_VOICE_NEEDS.languages] };
}

/** The speaking choice in use for one language. Which voice a person hears is
 *  their own preference, so it is matched here and not on the server. */
export function speakOfferInUse(
  view: VoiceGuideView,
  prefs: Pick<VoicePrefs, "ttsEngine" | "localVoice" | "voiceByLanguage">,
  language?: string,
): string | null {
  const choice = (language ? prefs.voiceByLanguage?.[language] : undefined)
    ?? { engine: prefs.ttsEngine, localVoice: prefs.localVoice };
  if (choice.engine === "server") return view.selection.speakServer;
  for (const offer of view.catalog.offers) {
    if (offer.apply.kind !== "speak" || offer.apply.engine !== choice.engine) continue;
    if (choice.engine === "browser") return offer.id;
    if (choice.localVoice && Object.values(offer.apply.localVoices ?? {}).includes(choice.localVoice)) return offer.id;
  }
  return null;
}

/** The person's preferences after a speak choice was applied for some of
 *  their languages: the per-language voices merged, and the main language's
 *  voice mirrored into the single-voice fields older clients read. */
export function withAppliedVoices(
  prefs: VoicePrefs,
  applied: VoiceGuidePrefs,
  mainLanguage: string | undefined,
): Pick<VoicePrefs, "voiceByLanguage" | "ttsEngine" | "lang" | "localVoice" | "localSpeaker"> {
  const voiceByLanguage = { ...prefs.voiceByLanguage, ...applied.voiceByLanguage };
  const main = mainLanguage ? voiceByLanguage[mainLanguage] : undefined;
  const next: Pick<VoicePrefs, "voiceByLanguage" | "ttsEngine" | "lang" | "localVoice" | "localSpeaker"> = {
    voiceByLanguage,
    ttsEngine: main?.engine ?? prefs.ttsEngine,
    lang: main?.lang ?? prefs.lang,
  };
  const localVoice = main ? main.localVoice : prefs.localVoice;
  if (localVoice) next.localVoice = localVoice;
  // A speaker belongs to the voice it was picked in.
  if (localVoice === prefs.localVoice && prefs.localSpeaker !== undefined) next.localSpeaker = prefs.localSpeaker;
  return next;
}

/** The pick for an offer id in a ranked list, or the recommendation when the
 *  id is unknown or not usable for these needs. */
export const pickOrBest = (picks: readonly VoicePick[], offerId: string | null | undefined): VoicePick | undefined =>
  picks.find((pick) => pick.offer.id === offerId) ?? picks[0];

/** A newer list than the one the person last chose from, whose recommendation
 *  differs from what they use: worth one calm line, never a prompt. */
export function betterChoice(
  view: VoiceGuideView,
  plan: VoicePlan,
  prefs: Pick<VoicePrefs, "guideRevision" | "ttsEngine" | "localVoice" | "voiceByLanguage">,
  mainLanguage?: string,
): { listen?: VoicePick; speak?: VoicePick } {
  if (prefs.guideRevision === undefined || view.catalog.revision <= prefs.guideRevision) return {};
  const listen = plan.listen[0];
  const speak = plan.speak[0];
  return {
    ...(listen && view.selection.listen && listen.offer.id !== view.selection.listen ? { listen } : {}),
    ...(speak && speak.offer.id !== speakOfferInUse(view, prefs, mainLanguage) ? { speak } : {}),
  };
}
