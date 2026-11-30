// The voice guide's catalog: ready-made choices ("offers") a person can take
// without knowing engines. An offer is data over an adapter this package
// already has. It names the provider, model and endpoint to apply, and carries
// the facts a recommendation needs: languages, where the audio is processed,
// cost, speed, quality and what has to be downloaded or typed first.
//
// Browser-safe. The list ships with the package (voiceCatalogData.ts) and a
// newer document can replace it without a release. `parseVoiceCatalog` is the
// only way a document gets in, and it never lets one reach past what the code
// can run: an unknown provider, an endpoint outside the allow-list, an unknown
// local model or voice or a region outside the code's list is skipped, never
// trusted. Beside the offers the document describes their vendors: how a person
// gets a key, and which of the code's own readers can tell what is left of the
// allowance.

import { LOCALES, type Locale } from "@polyth/contracts";
import { isAzureSpeechRegion } from "./azureRegions.ts";
import { providerCapabilities, type DictationProviderId } from "./providers.ts";
import { isTtsProviderId, type TtsProviderId } from "./ttsCatalog.ts";

export const VOICE_CATALOG_SCHEMA = 1;

export type VoiceRole = "listen" | "speak";
/** Where the audio (or the text to read) is processed: the device holding the
 *  microphone, the computer Polyth runs on, or a service on the internet. */
export type VoicePlacement = "device" | "computer" | "cloud";
/** `free`: costs nothing. `free-tier`: a standing allowance that covers
 *  everyday use. `credit`: free to start (a one-off credit or an allowance too
 *  small for daily use), paid after. `paid`: paid from the first use. */
export type VoiceCostKind = "free" | "free-tier" | "credit" | "paid";
export type VoiceGrade = 1 | 2 | 3;
/** A finer mark for the model list's meters; 5 is the best or fastest. */
export type VoiceScore = 1 | 2 | 3 | 4 | 5;
export type VoiceOfferStatus = "recommended" | "listed" | "retired";

export interface VoiceOfferCost {
  kind: VoiceCostKind;
  /** The published allowance or price in a few words (English, factual). */
  note?: string;
}

export interface VoiceOfferPrivacy {
  /** What the service keeps of the audio or text after it answered. */
  keeps: "nothing" | "briefly" | "stored" | "unknown";
  /** Whether it trains on that data unless the person opts out. */
  trains: "no" | "opt-out" | "yes" | "unknown";
}

/** Usage readers the code has (`voiceUsage.ts`). Each one fixes its own
 *  endpoint and the key it uses; a document only names one. */
export const VOICE_USAGE_READERS = ["elevenlabs", "deepgram", "soniox"] as const;
export type VoiceUsageReaderName = (typeof VOICE_USAGE_READERS)[number];

/** Plain steps for getting a key, by app locale; English is always there. */
export type VoiceHowTo = Readonly<{ en: readonly string[] } & Partial<Record<Locale, readonly string[]>>>;

/** One plain line by app locale; English is always there. */
export type VoiceLine = Readonly<{ en: string } & Partial<Record<Locale, string>>>;

export interface VoiceVendor {
  name: string;
  /** Where a key is issued; the same rule as `needs.key.url`. */
  keyUrl: string;
  howTo: VoiceHowTo;
  usage?: VoiceUsageReaderName;
}

export interface VoiceOfferRegion {
  /** Regions the service may be used in, all from the code's own list. */
  options: readonly string[];
  default?: string;
}

export interface VoiceOfferNeeds {
  /** The key slot in the server's voice settings and where a key is issued. */
  key?: { slot: string; url: string };
  /** Bytes to download before first use (one model, or one voice). */
  downloadBytes?: number;
  /** Memory the model wants on the computer. */
  memoryMb?: number;
  /** The service has to be told where the person's resource is (Azure). */
  region?: VoiceOfferRegion;
}

export interface VoiceListenApply {
  kind: "listen";
  provider: DictationProviderId;
  model?: string;
  /** OpenAI-compatible endpoints only; every other provider has a fixed one. */
  baseUrl?: string;
  /** Id in the local model catalog. */
  localModel?: string;
}

export interface VoiceSpeakApply {
  kind: "speak";
  engine: "browser" | "local" | "server";
  provider?: TtsProviderId;
  model?: string;
  voice?: string;
  /** OpenAI-compatible servers only. */
  baseUrl?: string;
  /** A service whose voices are per language: voice name by primary subtag. */
  voices?: Readonly<Record<string, string>>;
  /** Built-in voice id per language (primary subtag such as "uk"). */
  localVoices?: Readonly<Record<string, string>>;
}

export interface VoiceOffer {
  id: string;
  role: VoiceRole;
  label: string;
  vendor: string;
  /** Key in the catalog's `vendors`. */
  vendorId?: string;
  placement: VoicePlacement;
  /** Primary subtags; "*" stands for a broad multilingual model. */
  languages: readonly string[];
  /** Languages it is known to be very good at. */
  strong: readonly string[];
  /** Languages it lists but handles poorly. */
  weak: readonly string[];
  /** Languages a "*" model does not cover. */
  except: readonly string[];
  /** Listening: finds the language by itself. Speaking: one voice reads several. */
  autoLanguage: boolean;
  /** Follows a switch of language in the middle of speech. */
  mixed: boolean;
  /** Listening: words appear while the person speaks. Speaking: sound starts
   *  before the whole clip is made. */
  live: boolean;
  /** 3 is the fastest. */
  speed: VoiceGrade;
  /** 3 is the best. */
  quality: VoiceGrade;
  /** Finer marks than `speed` and `quality` for comparing models side by side:
   *  for local models, measured against each other on one reference computer
   *  (the order holds elsewhere, the times do not). Shown, never ranked by. */
  scores?: { accuracy: VoiceScore; speed: VoiceScore };
  /** What the choice is good for, in one plain line. */
  summary?: VoiceLine;
  cost: VoiceOfferCost;
  privacy: VoiceOfferPrivacy;
  needs: VoiceOfferNeeds;
  apply: VoiceListenApply | VoiceSpeakApply;
  status: VoiceOfferStatus;
  /** ISO date the facts were last checked against the vendor's pages. */
  checked: string;
  sources: readonly string[];
}

export interface VoiceCatalog {
  schema: number;
  /** Grows with every published list. */
  revision: number;
  /** ISO date of the list. */
  updated: string;
  /** By vendor id; the parser leaves it empty for a document without vendors.
   *  Read it through `voiceVendor`, never by a bare index. */
  vendors?: Readonly<Record<string, VoiceVendor>>;
  offers: readonly VoiceOffer[];
}

/** What a document may name. The caller passes what this build can run. */
export interface VoiceCatalogLimits {
  /** Hosts an offer may name as an endpoint. */
  hosts: readonly string[];
  localModels: readonly string[];
  localVoices: readonly string[];
}

export interface ParsedVoiceCatalog {
  catalog: VoiceCatalog;
  /** Offers (and vendors, as `vendors.<id>`) left out, with the reason; a newer
   *  list on an older build is normal. */
  skipped: { id: string; reason: string }[];
}

export class VoiceCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceCatalogError";
  }
}

/** Hosts the bundled list and any replacement may send audio, text or a key to. */
export const VOICE_ENDPOINT_HOSTS: readonly string[] = [
  "api.groq.com",
  "api.openai.com",
  "api.mistral.ai",
  "api.fireworks.ai",
  "api.together.xyz",
  "api.deepinfra.com",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_OFFERS = 200;
const MAX_TEXT = 160;
const MAX_VENDORS = 50;
const MAX_REGIONS = 100;
const MIN_STEPS = 2;
const MAX_STEPS = 5;
const VENDOR_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
/** A how-to step is shown as plain text: no tags, no emphasis or link syntax,
 *  no address a renderer could turn into a link, one line. */
const NOT_PLAIN_PATTERN = /[<>`\u0000-\u001f\u007f]|\]\(|\*\*|__|:\/\/|\bwww\.|\b(?:mailto|javascript|data):/i;
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const LANGUAGE_PATTERN = /^[a-z]{2,3}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VOICE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
const KEY_SLOT_PATTERN = /^(?:stt|dictation:[a-z0-9-]+|tts:[a-z0-9-]+)$/;

/** "uk-UA" → "uk"; anything that is not a language tag → "". */
export function primaryLanguage(tag: string): string {
  const primary = tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return LANGUAGE_PATTERN.test(primary) ? primary : "";
}

/** 0 not covered · 1 listed but poor · 2 covered · 3 very good. */
export function languageFit(offer: VoiceOffer, language: string): 0 | 1 | 2 | 3 {
  const lang = primaryLanguage(language);
  if (!lang || offer.except.includes(lang)) return 0;
  if (offer.weak.includes(lang)) return 1;
  if (offer.strong.includes(lang)) return 3;
  return offer.languages.includes(lang) || offer.languages.includes("*") ? 2 : 0;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, max = MAX_TEXT): string | undefined =>
  typeof value === "string" && value.trim() !== "" && value.length <= max ? value.trim() : undefined;

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;

const grade = (value: unknown): VoiceGrade | undefined =>
  value === 1 || value === 2 || value === 3 ? value : undefined;

const score = (value: unknown): VoiceScore | undefined =>
  value === 1 || value === 2 || value === 3 || value === 4 || value === 5 ? value : undefined;

/** Both marks or none: a half-filled pair would read as a model's weakness. */
function parseScores(value: unknown): VoiceOffer["scores"] {
  if (!isRecord(value)) return undefined;
  const accuracy = score(value.accuracy);
  const speed = score(value.speed);
  return accuracy && speed ? { accuracy, speed } : undefined;
}

const MAX_SUMMARY = 120;

/** A summary is plain text like a how-to step; a translation that breaks the
 *  rules is left out and English stands in for it. */
function parseSummary(value: unknown): VoiceLine | undefined {
  if (!isRecord(value)) return undefined;
  const plain = (entry: unknown): string | undefined => {
    const line = text(entry, MAX_SUMMARY);
    return line && !NOT_PLAIN_PATTERN.test(line) ? line : undefined;
  };
  const en = plain(value.en);
  if (!en) return undefined;
  const summary: { en: string } & Partial<Record<Locale, string>> = { en };
  for (const locale of LOCALES) {
    const line = locale === "en" ? undefined : plain(value[locale]);
    if (line) summary[locale] = line;
  }
  return summary;
}

/** The summary in the reader's language, or English. */
export function voiceLine(line: VoiceLine | undefined, locale: string): string | undefined {
  if (!line) return undefined;
  const own = (line as Partial<Record<string, string>>)[locale] ?? (line as Partial<Record<string, string>>)[locale.split("-")[0]!];
  return own ?? line.en;
}

function languages(value: unknown, allowAny: boolean): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 200) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return undefined;
    if (entry === "*") {
      if (!allowAny) return undefined;
      out.push("*");
      continue;
    }
    const lang = primaryLanguage(entry);
    if (!lang) return undefined;
    if (!out.includes(lang)) out.push(lang);
  }
  return out;
}

/** An endpoint is https on an allowed host, or plain http on this computer
 *  for a server the person runs. Nothing else, and never with credentials. */
function endpoint(value: unknown, hosts: readonly string[], keyed: boolean): string | undefined {
  const raw = text(value, 200);
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) return undefined;
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (loopback) {
    // A key typed for a service must not travel to whatever listens locally.
    if (keyed || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
  } else if (url.protocol !== "https:" || !hosts.includes(url.hostname)) {
    return undefined;
  }
  return raw.replace(/\/+$/, "");
}

function link(value: unknown): string | undefined {
  const raw = text(value, 200);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? raw : undefined;
  } catch {
    return undefined;
  }
}

function parseNeeds(value: unknown): VoiceOfferNeeds | string {
  if (value === undefined) return {};
  if (!isRecord(value)) return "needs";
  const needs: VoiceOfferNeeds = {};
  if (value.key !== undefined) {
    if (!isRecord(value.key)) return "needs.key";
    const slot = text(value.key.slot, 64);
    const url = link(value.key.url);
    if (!slot || !KEY_SLOT_PATTERN.test(slot) || !url) return "needs.key";
    needs.key = { slot, url };
  }
  for (const field of ["downloadBytes", "memoryMb"] as const) {
    const amount = value[field];
    if (amount === undefined) continue;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 64 * 2 ** 30) return `needs.${field}`;
    needs[field] = Math.round(amount);
  }
  if (value.region !== undefined) {
    const region = parseRegion(value.region);
    if (!region) return "needs.region";
    needs.region = region;
  }
  return needs;
}

/** The region becomes part of the host that receives the key, so one that the
 *  code does not list refuses the whole offer. */
function parseRegion(value: unknown): VoiceOfferRegion | undefined {
  if (!isRecord(value) || !Array.isArray(value.options)) return undefined;
  if (value.options.length === 0 || value.options.length > MAX_REGIONS) return undefined;
  if (!value.options.every(isAzureSpeechRegion)) return undefined;
  const options = [...new Set(value.options)];
  if (value.default === undefined) return { options };
  return isAzureSpeechRegion(value.default) && options.includes(value.default)
    ? { options, default: value.default }
    : undefined;
}

function howToSteps(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < MIN_STEPS || value.length > MAX_STEPS) return undefined;
  const steps: string[] = [];
  for (const entry of value) {
    const step = text(entry);
    if (!step || NOT_PLAIN_PATTERN.test(step)) return undefined;
    steps.push(step);
  }
  return steps;
}

function parseVendor(value: unknown): VoiceVendor | string {
  if (!isRecord(value)) return "vendor";
  const name = text(value.name, 40);
  if (!name) return "name";
  const keyUrl = link(value.keyUrl);
  if (!keyUrl) return "keyUrl";
  const raw = isRecord(value.howTo) ? value.howTo : {};
  const en = howToSteps(raw.en);
  if (!en) return "howTo.en";
  const howTo: { en: string[] } & Partial<Record<Locale, string[]>> = { en };
  // A translation that breaks the rules is left out; English stands in for it.
  for (const locale of LOCALES) {
    const steps = locale === "en" ? undefined : howToSteps(raw[locale]);
    if (steps) howTo[locale] = steps;
  }
  const usage = oneOf(value.usage, VOICE_USAGE_READERS);
  return usage ? { name, keyUrl, howTo, usage } : { name, keyUrl, howTo };
}

function parseVendors(value: unknown, skipped: ParsedVoiceCatalog["skipped"]): Record<string, VoiceVendor> {
  const vendors: Record<string, VoiceVendor> = {};
  if (value === undefined) return vendors;
  const entries = isRecord(value) ? Object.entries(value) : undefined;
  if (!entries || entries.length > MAX_VENDORS) {
    skipped.push({ id: "vendors", reason: "vendors" });
    return vendors;
  }
  for (const [id, entry] of entries) {
    const vendor = VENDOR_ID_PATTERN.test(id) ? parseVendor(entry) : "id";
    if (typeof vendor === "string") skipped.push({ id: `vendors.${id.slice(0, 40)}`, reason: vendor });
    else vendors[id] = vendor;
  }
  return vendors;
}

/** The vendor an id names. A document's ids may spell names every object
 *  already has ("constructor"), so only its own entries count. */
export function voiceVendor(catalog: Pick<VoiceCatalog, "vendors">, id: string | undefined): VoiceVendor | undefined {
  const vendors = catalog.vendors;
  return id !== undefined && vendors && Object.hasOwn(vendors, id) ? vendors[id] : undefined;
}

function parseApply(
  value: unknown,
  role: VoiceRole,
  limits: VoiceCatalogLimits,
  keyed: boolean,
): VoiceListenApply | VoiceSpeakApply | string {
  if (!isRecord(value) || value.kind !== role) return "apply.kind";
  if (role === "listen") {
    const provider = text(value.provider, 40) as DictationProviderId | undefined;
    const capabilities = provider ? providerCapabilities(provider) : undefined;
    if (!provider || !capabilities || !capabilities.publicApi) return "apply.provider";
    const apply: VoiceListenApply = { kind: "listen", provider };
    if (value.model !== undefined) {
      const model = text(value.model, 80);
      if (!model) return "apply.model";
      apply.model = model;
    }
    if (value.baseUrl !== undefined) {
      const baseUrl = provider === "openai-compatible" ? endpoint(value.baseUrl, limits.hosts, keyed) : undefined;
      if (!baseUrl) return "apply.baseUrl";
      apply.baseUrl = baseUrl;
    } else if (provider === "openai-compatible") {
      return "apply.baseUrl";
    }
    if (value.localModel !== undefined) {
      const localModel = text(value.localModel, 80);
      if (!localModel || !capabilities.local || !limits.localModels.includes(localModel)) return "apply.localModel";
      apply.localModel = localModel;
    }
    return apply;
  }
  const engine = oneOf(value.engine, ["browser", "local", "server"] as const);
  if (!engine) return "apply.engine";
  const apply: VoiceSpeakApply = { kind: "speak", engine };
  if (engine === "server") {
    if (!isTtsProviderId(value.provider)) return "apply.provider";
    apply.provider = value.provider;
    for (const field of ["model", "voice"] as const) {
      if (value[field] === undefined) continue;
      const entry = text(value[field], 80);
      if (!entry) return `apply.${field}`;
      apply[field] = entry;
    }
    if (value.baseUrl !== undefined) {
      const baseUrl = value.provider === "openai-compatible" ? endpoint(value.baseUrl, limits.hosts, keyed) : undefined;
      if (!baseUrl) return "apply.baseUrl";
      apply.baseUrl = baseUrl;
    } else if (value.provider === "openai-compatible") {
      return "apply.baseUrl";
    }
    if (value.voices !== undefined) {
      if (!isRecord(value.voices)) return "apply.voices";
      const voices: Record<string, string> = {};
      for (const [tag, name] of Object.entries(value.voices)) {
        const lang = primaryLanguage(tag);
        // The same plain-name rule the server applies to a typed voice.
        if (!lang || typeof name !== "string" || !VOICE_NAME_PATTERN.test(name)) return "apply.voices";
        voices[lang] = name;
      }
      apply.voices = voices;
    }
  }
  if (engine === "local") {
    if (!isRecord(value.localVoices)) return "apply.localVoices";
    const voices: Record<string, string> = {};
    for (const [tag, id] of Object.entries(value.localVoices)) {
      const lang = primaryLanguage(tag);
      if (!lang || typeof id !== "string" || !limits.localVoices.includes(id)) return "apply.localVoices";
      voices[lang] = id;
    }
    if (Object.keys(voices).length === 0) return "apply.localVoices";
    apply.localVoices = voices;
  }
  return apply;
}

function parseOffer(value: unknown, limits: VoiceCatalogLimits): VoiceOffer | string {
  if (!isRecord(value)) return "offer";
  const id = text(value.id, 64);
  if (!id || !ID_PATTERN.test(id)) return "id";
  const role = oneOf(value.role, ["listen", "speak"] as const);
  if (!role) return "role";
  const label = text(value.label, 60);
  const vendor = text(value.vendor, 40);
  if (!label || !vendor) return "label";
  const placement = oneOf(value.placement, ["device", "computer", "cloud"] as const);
  if (!placement) return "placement";
  const covered = languages(value.languages, true);
  const strong = languages(value.strong, false);
  const weak = languages(value.weak, false);
  const except = languages(value.except, false);
  if (!covered || covered.length === 0 || !strong || !weak || !except) return "languages";
  const speed = grade(value.speed);
  const quality = grade(value.quality);
  if (!speed || !quality) return "grade";
  if (!isRecord(value.cost)) return "cost";
  const costKind = oneOf(value.cost.kind, ["free", "free-tier", "credit", "paid"] as const);
  if (!costKind) return "cost";
  const privacy = isRecord(value.privacy) ? value.privacy : {};
  const needs = parseNeeds(value.needs);
  if (typeof needs === "string") return needs;
  const apply = parseApply(value.apply, role, limits, needs.key !== undefined);
  if (typeof apply === "string") return apply;
  // Only the Azure adapters read a region from the settings this list applies.
  if (needs.region && apply.provider !== "azure") return "needs.region";
  // A local engine never needs a key, and a place on this computer or device
  // never names a service endpoint: such an offer describes something else
  // than it applies.
  // A typed key is filed under the service the offer applies, never another's:
  // a list cannot make a person's key for one service land in a second one's slot.
  if (needs.key) {
    const slots = apply.kind === "listen"
      ? apply.provider === "openai-compatible" ? ["dictation:openai-compatible", "stt"] : [`dictation:${apply.provider}`]
      : apply.engine === "server" && apply.provider ? [`tts:${apply.provider}`] : [];
    if (!slots.includes(needs.key.slot)) return "needs.key";
  }
  const remote = apply.kind === "listen"
    ? !providerCapabilities(apply.provider)?.local && !isLoopback(apply.baseUrl)
    : apply.engine === "server" && !isLoopback(apply.baseUrl);
  if (remote !== (placement === "cloud")) return "placement";
  const checked = text(value.checked, 10);
  if (!checked || !DATE_PATTERN.test(checked)) return "checked";
  const sources: string[] = [];
  if (Array.isArray(value.sources)) {
    for (const entry of value.sources.slice(0, 6)) {
      const url = link(entry);
      if (url) sources.push(url);
    }
  }
  const note = text(value.cost.note, 120);
  const vendorId = text(value.vendorId, 40);
  const scores = parseScores(value.scores);
  const summary = parseSummary(value.summary);
  return {
    id,
    role,
    label,
    vendor,
    ...(vendorId ? { vendorId } : {}),
    placement,
    languages: covered,
    strong,
    weak,
    except,
    autoLanguage: value.autoLanguage === true,
    mixed: value.mixed === true,
    live: value.live === true,
    speed,
    quality,
    ...(scores ? { scores } : {}),
    ...(summary ? { summary } : {}),
    cost: note ? { kind: costKind, note } : { kind: costKind },
    privacy: {
      keeps: oneOf(privacy.keeps, ["nothing", "briefly", "stored", "unknown"] as const) ?? "unknown",
      trains: oneOf(privacy.trains, ["no", "opt-out", "yes", "unknown"] as const) ?? "unknown",
    },
    needs,
    apply,
    status: oneOf(value.status, ["recommended", "listed", "retired"] as const) ?? "listed",
    checked,
    sources,
  };
}

function isLoopback(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Reads a catalog document. Throws when the document as a whole cannot be
 * used (wrong shape, a schema this build does not know); a single offer this
 * build cannot run is skipped and reported.
 */
export function parseVoiceCatalog(input: unknown, limits: VoiceCatalogLimits): ParsedVoiceCatalog {
  if (!isRecord(input)) throw new VoiceCatalogError("The voice catalog is not an object.");
  if (input.schema !== VOICE_CATALOG_SCHEMA) throw new VoiceCatalogError("The voice catalog has a schema this version does not read.");
  const revision = input.revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    throw new VoiceCatalogError("The voice catalog has no revision.");
  }
  const updated = text(input.updated, 10);
  if (!updated || !DATE_PATTERN.test(updated)) throw new VoiceCatalogError("The voice catalog has no date.");
  if (!Array.isArray(input.offers) || input.offers.length > MAX_OFFERS) {
    throw new VoiceCatalogError("The voice catalog has no usable list of offers.");
  }
  const offers: VoiceOffer[] = [];
  const skipped: ParsedVoiceCatalog["skipped"] = [];
  const vendors = parseVendors(input.vendors, skipped);
  const seen = new Set<string>();
  for (const entry of input.offers) {
    const offer = parseOffer(entry, limits);
    const id = isRecord(entry) && typeof entry.id === "string" ? entry.id.slice(0, 64) : "?";
    if (typeof offer === "string") {
      skipped.push({ id, reason: offer });
    } else if (seen.has(offer.id)) {
      skipped.push({ id, reason: "duplicate" });
    } else {
      seen.add(offer.id);
      // The offer stands without its vendor; it only loses the id.
      if (offer.vendorId !== undefined && !voiceVendor({ vendors }, offer.vendorId)) delete offer.vendorId;
      offers.push(offer);
    }
  }
  return { catalog: { schema: VOICE_CATALOG_SCHEMA, revision, updated, vendors, offers }, skipped };
}
