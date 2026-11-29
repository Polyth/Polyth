// What a choice still needs, its property glyphs, its detail card and what is
// left of its vendor's allowance, composed from the guide's data. Pure: the
// components in `voiceGlyphs.tsx` and `voiceService.tsx` draw these.

import {
  languageFit,
  type VoiceGuideView,
  type VoiceOffer,
  type VoiceStep,
  type VoiceUsageView,
  type VoiceVendor,
} from "../src/browser.ts";
import {
  costFact, formatSize, joinFacts, languageName, listNames, placeFact, privacyFacts, sentence,
} from "./voiceFacts.ts";
import { formatDate, formatNumber, getLocale, tr } from "../../../apps/web/src/i18n/index.ts";

export type RegionStep = Extract<VoiceStep, { kind: "region" }>;

/** The service needs a region and the server holds none for this role. */
export const needsRegion = (offer: VoiceOffer, view: Pick<VoiceGuideView, "environment">): boolean =>
  offer.needs.region !== undefined && !view.environment.regions?.[offer.role];

/** The region step as the guide builds it, for a screen that has the view but
 *  no pick (the landing, setup after a choice was applied). */
export function regionStepOf(offer: VoiceOffer, view: Pick<VoiceGuideView, "environment">): RegionStep | undefined {
  const region = offer.needs.region;
  if (!region || !needsRegion(offer, view)) return undefined;
  return {
    kind: "region",
    options: region.options,
    ...(region.default ? { default: region.default } : {}),
    ...(view.environment.regions?.[offer.role === "listen" ? "speak" : "listen"] ? { sameAsOther: true } : {}),
  };
}

const needsKeyHere = (offer: VoiceOffer, view: Pick<VoiceGuideView, "environment">): boolean =>
  offer.needs.key !== undefined && !view.environment.keyed.includes(offer.id);

/** Anything a person still has to type before the choice can work. */
export const needsSetup = (offer: VoiceOffer, view: Pick<VoiceGuideView, "environment">): boolean =>
  needsKeyHere(offer, view) || needsRegion(offer, view);

/** The steps a screen without a pick shows: the key and the region. */
export function setupSteps(offer: VoiceOffer, view: Pick<VoiceGuideView, "environment">): VoiceStep[] {
  const steps: VoiceStep[] = [];
  if (needsKeyHere(offer, view) && offer.needs.key) steps.push({ kind: "key", url: offer.needs.key.url });
  const region = regionStepOf(offer, view);
  if (region) steps.push(region);
  return steps;
}

export const vendorOf = (offer: VoiceOffer, view: Pick<VoiceGuideView, "catalog">): VoiceVendor | undefined =>
  offer.vendorId ? view.catalog.vendors?.[offer.vendorId] : undefined;

/** The vendor's steps for the interface language: the exact locale, then its
 *  base language, then English. */
export function howToSteps(vendor: VoiceVendor | undefined, locale: string = getLocale()): readonly string[] {
  if (!vendor) return [];
  const howTo = vendor.howTo as Readonly<Record<string, readonly string[] | undefined>>;
  return howTo[locale] ?? howTo[locale.split("-")[0]!] ?? vendor.howTo.en;
}

/** "console.groq.com" for a link a person is about to follow. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

// Glyphs: one quiet mark per thing a person decides by. Each carries the few
// words its tip and accessible name say; `word` is shown beside the mark where
// the mark alone could not tell the value (cost, what is still needed).

export type GlyphId = "place" | "cost" | "privacy" | "live" | "languages" | "key" | "region" | "download";
export type GlyphMark =
  | "device" | "computer" | "cloud" | "cost" | "private" | "exposed" | "unknown"
  | "live" | "turns" | "languages" | "key" | "region" | "download";

export interface Glyph {
  id: GlyphId;
  mark: GlyphMark;
  /** Shown beside the mark. */
  word?: string;
  /** The tip and the accessible name. */
  label: string;
}

/** Whether what is said or read leaves the device that holds it. */
export const leaves = (offer: VoiceOffer, deviceListening?: "device" | "cloud" | "none"): boolean =>
  offer.placement === "cloud" || (offer.placement === "device" && offer.role === "listen" && deviceListening !== "device");

export function privacyMark(offer: VoiceOffer, deviceListening?: "device" | "cloud" | "none"): "private" | "exposed" | "unknown" {
  if (!leaves(offer, deviceListening)) return "private";
  const { keeps, trains } = offer.privacy;
  if (keeps === "stored" || trains === "yes" || trains === "opt-out") return "exposed";
  if (keeps === "unknown" || trains === "unknown") return "unknown";
  return "private";
}

const COST_TIP = {
  free: "voicepage.glyph.costFree",
  "free-tier": "voicepage.glyph.costFreeTier",
  credit: "voicepage.glyph.costCredit",
  paid: "voicepage.glyph.costPaid",
} as const;

export function liveLabel(offer: VoiceOffer): string {
  if (offer.role === "listen") return tr(offer.live ? "voicepage.reason.live" : "voicepage.glyph.notLive");
  return tr(offer.live ? "voicepage.reason.liveSpeak" : "voicepage.glyph.notLiveSpeak");
}

const FIT_KEYS = ["voicepage.glyph.fit0", "voicepage.glyph.fit1", "voicepage.glyph.fit2", "voicepage.glyph.fit3"] as const;

/** How well it reads each of the person's languages, and whether it finds
 *  the language itself. */
export function languagesLabel(offer: VoiceOffer, mine: readonly string[]): string {
  const fits = mine.map((language) => tr(FIT_KEYS[languageFit(offer, language)], { language: languageName(language) }));
  return sentence(joinFacts([
    ...(fits.length > 0 ? fits : [offer.languages.includes("*") ? tr("voicepage.fact.manyLanguages") : tr("voicepage.card.languageCount", { count: offer.languages.length })]),
    offer.role === "listen" && offer.autoLanguage && offer.languages.length > 1 && tr("voicepage.fact.detects"),
  ]));
}

export function privacyLabel(offer: VoiceOffer, deviceListening?: "device" | "cloud" | "none"): string {
  if (!leaves(offer, deviceListening)) {
    return tr(offer.placement === "computer" ? "voicepage.glyph.staysComputer" : "voicepage.glyph.staysDevice");
  }
  return sentence(joinFacts(privacyFacts(offer, deviceListening)));
}

export function offerGlyphs(offer: VoiceOffer, options: {
  steps?: readonly VoiceStep[];
  mine?: readonly string[];
  deviceListening?: "device" | "cloud" | "none";
} = {}): Glyph[] {
  const steps = options.steps ?? [];
  const where = offer.placement === "computer" ? "voicepage.where.computer"
    : offer.placement === "device" ? "voicepage.where.device" : "voicepage.where.online";
  const glyphs: Glyph[] = [
    { id: "place", mark: offer.placement, word: sentence(tr(where)), label: placeFact(offer, options.deviceListening) },
    { id: "cost", mark: "cost", word: costFact(offer), label: tr(COST_TIP[offer.cost.kind]) },
    { id: "privacy", mark: privacyMark(offer, options.deviceListening), label: privacyLabel(offer, options.deviceListening) },
    { id: "live", mark: offer.live ? "live" : "turns", label: sentence(liveLabel(offer)) },
    { id: "languages", mark: "languages", label: languagesLabel(offer, options.mine ?? []) },
  ];
  const bytes = steps.reduce((sum, step) => sum + (step.kind === "download" ? step.bytes : 0), 0);
  if (bytes > 0) {
    const size = formatSize(bytes);
    glyphs.push({ id: "download", mark: "download", word: size, label: tr("voicepage.glyph.download", { size }) });
  }
  if (steps.some((step) => step.kind === "key")) {
    glyphs.push({ id: "key", mark: "key", word: tr("voicepage.glyph.keyWord"), label: tr("voicepage.glyph.key", { service: offer.vendor }) });
  }
  if (steps.some((step) => step.kind === "region")) {
    glyphs.push({ id: "region", mark: "region", word: tr("voicepage.glyph.regionWord"), label: tr("voicepage.glyph.region", { service: offer.vendor }) });
  }
  return glyphs;
}

// The detail card.

const KEEPS = {
  nothing: "voicepage.card.keepsNothing",
  briefly: "voicepage.card.keepsBriefly",
  stored: "voicepage.card.keepsStored",
  unknown: "voicepage.card.notSaid",
} as const;
const TRAINS = {
  no: "voicepage.card.trainsNo",
  "opt-out": "voicepage.card.trainsOptOut",
  yes: "voicepage.card.trainsYes",
  unknown: "voicepage.card.notSaid",
} as const;

export interface CardLanguage {
  code: string;
  name: string;
  fit: 0 | 1 | 2 | 3;
  /** "very good", "covered", "weak", "not covered". */
  word: string;
}

export interface OfferCard {
  title: string;
  vendor: string;
  /** Plain facts: where, live or not, speed and quality where they stand out. */
  facts: string[];
  cost: string;
  costNote?: string;
  /** Null when nothing leaves: `stays` says so instead. */
  privacy: { keeps: string; trains: string } | null;
  stays?: string;
  mine: CardLanguage[];
  /** The rest of what it reads, in a few words. */
  others: string;
  except?: string;
  detects: boolean;
  needs: string[];
  checked: string;
  sources: Array<{ url: string; host: string }>;
}

const FIT_WORD = ["voicepage.card.fit0", "voicepage.card.fit1", "voicepage.card.fit2", "voicepage.card.fit3"] as const;

export function offerCard(offer: VoiceOffer, options: {
  steps?: readonly VoiceStep[];
  mine?: readonly string[];
  deviceListening?: "device" | "cloud" | "none";
} = {}): OfferCard {
  const mine = options.mine ?? [];
  const steps = options.steps ?? [];
  const leaving = leaves(offer, options.deviceListening);
  const grades = joinFacts([offer.speed === 3 && tr("voicepage.reason.fast"), offer.quality === 3 && tr("voicepage.reason.accurate")]);
  const facts = [
    placeFact(offer, options.deviceListening),
    sentence(liveLabel(offer)),
    ...(grades ? [sentence(grades)] : []),
    ...(offer.role === "listen" && !offer.autoLanguage && offer.languages.length > 1 ? [tr("voicepage.card.oneLanguage")] : []),
    // Azure's free tier hears short audio in one named language; longer takes
    // need fast transcription, which F0 does not have.
    ...(offer.apply.kind === "listen" && offer.apply.provider === "azure" && offer.cost.kind === "free-tier"
      ? [tr("voicepage.card.azureFree")] : []),
  ];
  const rest = offer.languages.filter((language) => language !== "*" && !mine.includes(language));
  const others = offer.languages.includes("*")
    ? tr("voicepage.fact.manyLanguages")
    : rest.length === 0 ? ""
      : rest.length <= 4 ? listNames(rest.map(languageName))
        : tr("voicepage.card.andMore", { names: listNames(rest.slice(0, 3).map(languageName)), count: rest.length - 3 });
  const needs: string[] = [];
  const bytes = steps.reduce((sum, step) => sum + (step.kind === "download" ? step.bytes : 0), 0) || offer.needs.downloadBytes || 0;
  if (bytes > 0) needs.push(tr("voicepage.card.download", { size: formatSize(bytes) }));
  if (offer.needs.memoryMb) needs.push(tr("voicepage.card.memory", { size: formatSize(offer.needs.memoryMb * 1_000_000) }));
  if (offer.needs.key) needs.push(tr("voicepage.card.key", { service: offer.vendor }));
  if (offer.needs.region) needs.push(tr("voicepage.card.region", { service: offer.vendor }));
  return {
    title: offer.label,
    vendor: offer.vendor,
    facts,
    cost: costFact(offer),
    ...(offer.cost.note ? { costNote: offer.cost.note } : {}),
    privacy: leaving ? { keeps: tr(KEEPS[offer.privacy.keeps]), trains: tr(TRAINS[offer.privacy.trains]) } : null,
    ...(leaving ? {} : { stays: privacyLabel(offer, options.deviceListening) }),
    mine: mine.map((code) => {
      const fit = languageFit(offer, code);
      return { code, name: languageName(code), fit, word: tr(FIT_WORD[fit]) };
    }),
    others,
    ...(offer.except.length > 0 ? { except: listNames(offer.except.map(languageName)) } : {}),
    detects: offer.role === "listen" && offer.autoLanguage && offer.languages.length > 1,
    needs,
    checked: checkedDate(offer.checked),
    sources: sourceLabels(offer.sources),
  };
}

/** A link's host, with the first part of its path where several sources
 *  share one host, so three pages of one vendor do not read the same. */
export function sourceLabels(urls: readonly string[]): Array<{ url: string; host: string }> {
  const hosts = urls.map(hostOf);
  return urls.map((url, index) => {
    const host = hosts[index]!;
    if (hosts.filter((other) => other === host).length < 2) return { url, host };
    try {
      const part = new URL(url).pathname.split("/").filter(Boolean).pop();
      const short = part && part.length > 24 ? `${part.slice(0, 23)}…` : part;
      return { url, host: short ? `${host}/…/${short}` : host };
    } catch {
      return { url, host };
    }
  });
}

export function checkedDate(date: string): string {
  const time = Date.parse(date);
  return Number.isFinite(time) ? formatDate(time, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : date;
}

// What is left of an allowance.

type Counted = Extract<VoiceUsageView, { state: "ok" }>;

function amount(value: number, unit: Counted["unit"]): string {
  if (unit === "usd") return formatNumber(value, { style: "currency", currency: "USD" });
  return formatNumber(value, { maximumFractionDigits: unit === "hours" ? 1 : 0 });
}

/** "7,420 of 10,000 credits left, resets 12 December"; null when the vendor
 *  said nothing a person could use. */
export function usageText(usage: VoiceUsageView | null | undefined): string | null {
  if (!usage || usage.state !== "ok") return null;
  const { unit } = usage;
  const unitWord = unit === "credits" ? tr("voicepage.usage.credits") : unit === "hours" ? tr("voicepage.usage.hours") : "";
  const remaining = usage.remaining ?? (usage.limit !== undefined && usage.used !== undefined ? Math.max(0, usage.limit - usage.used) : undefined);
  let text: string | null = null;
  if (usage.kind === "spend") {
    if (usage.used !== undefined) text = tr("voicepage.usage.spent", { used: amount(usage.used, unit) });
  } else if (usage.kind === "balance") {
    if (remaining !== undefined) text = tr("voicepage.usage.balance", { left: amount(remaining, unit) });
  } else if (remaining !== undefined && usage.limit !== undefined) {
    text = unitWord
      ? tr("voicepage.usage.leftOf", { left: amount(remaining, unit), limit: amount(usage.limit, unit), unit: unitWord })
      : tr("voicepage.usage.leftOfMoney", { left: amount(remaining, unit), limit: amount(usage.limit, unit) });
  } else if (remaining !== undefined) {
    text = unitWord
      ? tr("voicepage.usage.left", { left: amount(remaining, unit), unit: unitWord })
      : tr("voicepage.usage.leftMoney", { left: amount(remaining, unit) });
  }
  if (text && usage.resetsAt !== undefined && Number.isFinite(usage.resetsAt)) {
    text = tr("voicepage.usage.resets", { amount: text, date: formatDate(usage.resetsAt, { day: "numeric", month: "long" }) });
  }
  return text;
}
