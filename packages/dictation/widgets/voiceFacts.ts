// The words for a choice in the voice guide, composed from its data. Every
// fact line is a list of parts joined with " · "; nothing is claimed that the
// offer does not say, and "unknown" is never read as "no".

import {
  type VoiceCatalog,
  type VoiceGap,
  type VoiceGuideDownload,
  type VoiceGuideView,
  type VoiceOffer,
  type VoicePick,
  type VoiceReason,
  type VoiceStep,
} from "../src/browser.ts";
import { formatNumber, getLocale, tr } from "../../../apps/web/src/i18n/index.ts";

const FACT_SEPARATOR = " · ";
/** For a part that stands first on its own line. */
export const sentence = (text: string): string => text.charAt(0).toLocaleUpperCase(getLocale()) + text.slice(1);
export const joinFacts = (facts: ReadonlyArray<string | undefined | null | false>): string =>
  facts.filter((fact): fact is string => typeof fact === "string" && fact !== "").join(FACT_SEPARATOR);

export function languageName(code: string): string {
  try {
    const name = new Intl.DisplayNames([getLocale()], { type: "language" }).of(code);
    if (name) return name.charAt(0).toLocaleUpperCase(getLocale()) + name.slice(1);
  } catch { /* unknown tag: show it as typed */ }
  return code;
}

export function listNames(names: readonly string[]): string {
  try {
    return new Intl.ListFormat(getLocale(), { style: "long", type: "conjunction" }).format(names);
  } catch {
    return names.join(", ");
  }
}

export function formatSize(bytes: number): string {
  const megabytes = bytes / 1_000_000;
  const giga = megabytes >= 1000;
  return formatNumber(giga ? megabytes / 1000 : Math.max(1, Math.round(megabytes)), {
    style: "unit",
    unit: giga ? "gigabyte" : "megabyte",
    unitDisplay: "short",
    maximumFractionDigits: giga ? 1 : 0,
  });
}

/** "3 days ago" for the list's own date; empty when it cannot be read. */
export function relativeDay(date: string, now = Date.now()): string {
  const then = Date.parse(date);
  if (!Number.isFinite(then)) return "";
  const days = Math.min(0, Math.round((then - now) / 86_400_000));
  try {
    const format = new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto" });
    return days > -14 ? format.format(days, "day")
      : days > -60 ? format.format(Math.round(days / 7), "week")
        : format.format(Math.round(days / 30), "month");
  } catch {
    return date;
  }
}

/** The languages an offer lists: two names and how many more, the person's
 *  own first. */
export function languagesFact(offer: VoiceOffer, mine: readonly string[] = []): string {
  if (offer.languages.includes("*")) return tr("voicepage.fact.manyLanguages");
  const ordered = [
    ...mine.filter((language) => offer.languages.includes(language)),
    ...offer.languages.filter((language) => !mine.includes(language)),
  ];
  const names = ordered.map(languageName);
  if (names.length <= 3) return names.join(", ");
  return tr("voicepage.fact.languagesMore", { first: names[0]!, second: names[1]!, count: names.length - 2 });
}

/** Where the work happens, and what leaves with it. */
export function placeFact(offer: VoiceOffer, deviceListening?: "device" | "cloud" | "none"): string {
  const listen = offer.role === "listen";
  switch (offer.placement) {
    case "computer":
      return tr(listen ? "voicepage.fact.computerListen" : "voicepage.fact.computerSpeak");
    case "device":
      if (!listen) return tr("voicepage.fact.device");
      return tr(deviceListening === "device" ? "voicepage.fact.deviceListenLocal"
        : "voicepage.fact.deviceListenMaker");
    case "cloud":
      return tr(listen ? "voicepage.fact.cloudListen" : "voicepage.fact.cloudSpeak", { service: offer.vendor });
  }
}

export function costFact(offer: VoiceOffer): string {
  switch (offer.cost.kind) {
    case "free": return tr("voicepage.fact.free");
    case "free-tier": return tr("voicepage.fact.freeTier");
    case "credit": return tr("voicepage.fact.credit");
    case "paid": return tr("voicepage.fact.paid");
  }
}

/** What a service says it does with the audio or text it is sent. Only for
 *  offers where something leaves: a local engine's place says it already. */
export function privacyFacts(offer: VoiceOffer, deviceListening?: "device" | "cloud" | "none"): string[] {
  const leaves = offer.placement === "cloud"
    || (offer.placement === "device" && offer.role === "listen" && deviceListening !== "device");
  if (!leaves) return [];
  const keeps = {
    nothing: "voicepage.fact.keepsNothing",
    briefly: "voicepage.fact.keepsBriefly",
    stored: "voicepage.fact.keepsStored",
    unknown: "voicepage.fact.keepsUnknown",
  } as const;
  const trains = {
    no: "voicepage.fact.trainsNo",
    "opt-out": "voicepage.fact.trainsOptOut",
    yes: "voicepage.fact.trainsYes",
    unknown: "voicepage.fact.trainsUnknown",
  } as const;
  return [tr(keeps[offer.privacy.keeps]), tr(trains[offer.privacy.trains])];
}

export const needsKey = (offer: VoiceOffer, view: VoiceGuideView): boolean =>
  offer.needs.key !== undefined && !view.environment.keyed.includes(offer.id);

export const downloadBytes = (steps: readonly VoiceStep[]): number =>
  steps.reduce((sum, step) => sum + (step.kind === "download" ? step.bytes : 0), 0);

/** The one meta line of a choice: where, cost, what is still missing, and
 *  its languages. */
export function offerFacts(
  offer: VoiceOffer,
  options: {
    steps?: readonly VoiceStep[];
    mine?: readonly string[];
    deviceListening?: "device" | "cloud" | "none";
    /** Leave the size out where the screen's action already gives the total. */
    download?: boolean;
    /** Leave the languages out where the line's reason already names them. */
    languages?: boolean;
    /** Say how much memory a model on this computer or device uses. */
    memory?: boolean;
  } = {},
): string {
  const steps = options.steps ?? [];
  const bytes = options.download === false ? 0 : downloadBytes(steps);
  return joinFacts([
    placeFact(offer, options.deviceListening),
    costFact(offer),
    bytes > 0 && tr("voicepage.fact.download", { size: formatSize(bytes) }),
    options.memory === true && offer.placement !== "cloud" && offer.needs.memoryMb !== undefined && offer.needs.memoryMb > 0
      && tr("voicepage.fact.memory", { size: formatSize(offer.needs.memoryMb * 1_000_000) }),
    steps.some((step) => step.kind === "key") && tr("voicepage.fact.needsKey"),
    steps.some((step) => step.kind === "region") && tr("voicepage.fact.needsRegion"),
    options.languages !== false && languagesFact(offer, options.mine),
    offer.role === "listen" && offer.autoLanguage && offer.languages.length > 1 && tr("voicepage.fact.detects"),
  ]);
}

const REASONS: Partial<Record<VoiceReason, Parameters<typeof tr>[0]>> = {
  "strong-language": "voicepage.reason.strongLanguage",
  "all-languages": "voicepage.reason.allLanguages",
  mixed: "voicepage.fact.detects",
  live: "voicepage.reason.live",
  fast: "voicepage.reason.fast",
  accurate: "voicepage.reason.accurate",
};

/** Why a choice fits, leaving out what its fact line already says. */
export function reasonLine(pick: VoicePick): string {
  const speak = pick.offer.role === "speak";
  const seen = new Set<string>();
  return sentence(joinFacts(pick.reasons.map((reason) => {
    // The fact line already says "detects the language of each phrase".
    if (reason === "mixed") return "";
    const key = reason === "live" && speak ? "voicepage.reason.liveSpeak" : REASONS[reason];
    if (!key || seen.has(key)) return "";
    seen.add(key);
    return tr(key);
  })));
}

export function gapText(gap: VoiceGap): string {
  switch (gap.kind) {
    case "language": return tr("voicepage.gap.language", { language: languageName(gap.language) });
    case "weak-language": return tr("voicepage.gap.weakLanguage", { language: languageName(gap.language) });
    case "one-language": return tr("voicepage.gap.oneLanguage");
    case "no-mixing": return tr("voicepage.gap.noMixing");
    case "not-live": return tr("voicepage.gap.notLive");
  }
}

export const findOffer = (catalog: VoiceCatalog, id: string | null | undefined): VoiceOffer | undefined =>
  id ? catalog.offers.find((offer) => offer.id === id) : undefined;

/** What is being fetched, or failed, for one offer. The speech runtime is
 *  shared: it belongs to every offer that runs on this computer. */
export function offerDownloads(offer: VoiceOffer, downloads: readonly VoiceGuideDownload[]): VoiceGuideDownload[] {
  const apply = offer.apply;
  const voices = apply.kind === "speak" && apply.engine === "local" ? Object.values(apply.localVoices ?? {}) : [];
  const local = apply.kind === "listen" ? apply.localModel !== undefined : apply.engine === "local";
  if (!local) return [];
  return downloads.filter((item) => item.kind === "runtime"
    || (apply.kind === "listen" ? item.kind === "model" && item.id === apply.localModel
      : item.kind === "voice" && voices.includes(item.id)));
}

export const isPending = (item: VoiceGuideDownload): boolean => item.state !== "failed";

/** "Downloading · 241 of 560 MB", with the fraction for a progress bar. */
export function downloadProgress(items: readonly VoiceGuideDownload[]): { text: string; fraction: number | null; failed: string | null } | null {
  if (items.length === 0) return null;
  const failed = items.find((item) => item.state === "failed");
  if (failed) return { text: tr("voicepage.progress.failed"), fraction: null, failed: failed.error ?? "" };
  const done = items.reduce((sum, item) => sum + item.downloadedBytes, 0);
  const total = items.reduce((sum, item) => sum + item.totalBytes, 0);
  if (total <= 0) return { text: tr("voicepage.progress.starting"), fraction: null, failed: null };
  return {
    text: tr("voicepage.progress.downloading", { done: formatSize(done), total: formatSize(total) }),
    fraction: Math.min(1, done / total),
    failed: null,
  };
}
