// Server-side synthesis for the server voice (`/api/tts/speak`). Each service
// returns one complete clip; the ones that can also return raw PCM while it
// is being generated (`streamsPcm`) let playback start before synthesis ends.
// Keys are resolved from env references by the caller and only ever travel to
// the service's own fixed endpoint.
import { createHash, createHmac } from "node:crypto";
import { isAzureSpeechRegion } from "./azureRegions.ts";
import { ttsProviderInfo, type TtsProviderId } from "./ttsCatalog.ts";

export interface TtsSynthesisSettings {
  provider: TtsProviderId;
  baseUrl: string;
  model: string;
  voice: string;
  region: string;
}

export interface TtsSynthesisRequest {
  settings: TtsSynthesisSettings;
  text: string;
  /** BCP-47 tag of the text; Google needs one when the voice does not name it. */
  lang?: string;
  key?: string;
  secret?: string;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
  now?: () => Date;
}

export interface TtsClip {
  audio: Buffer;
  contentType: string;
}

/** Audio as the service generates it: signed 16-bit little-endian mono PCM. */
export interface TtsPcmStream {
  body: ReadableStream<Uint8Array>;
  sampleRate: number;
}

/** Services whose HTTP API streams headerless PCM16 (checked against their
 *  API references, 2026-11): OpenAI `response_format: "pcm"` (24 kHz),
 *  ElevenLabs `/stream?output_format=pcm_24000`, Amazon Polly
 *  `OutputFormat: "pcm"` (16 kHz, its highest PCM rate), Azure
 *  `raw-24khz-16bit-mono-pcm`, Cartesia `/tts/bytes` with a raw container.
 *  Google's REST call returns one base64 document, Gradium is used for whole
 *  clips, and an OpenAI-compatible server is not known to support `pcm`. */
export const streamsPcm = (provider: TtsProviderId): boolean =>
  provider === "openai" || provider === "elevenlabs" || provider === "polly"
  || provider === "azure" || provider === "cartesia";

/** A failed upstream call; `status` is the service's HTTP status when it answered. */
export class TtsUpstreamError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

const upstream = async (response: Response, label: string): Promise<Response> => {
  if (response.ok) return response;
  throw new TtsUpstreamError(`${label} error: HTTP ${response.status}`, response.status);
};

const clip = async (response: Response, fallbackType: string): Promise<TtsClip> => ({
  audio: Buffer.from(await response.arrayBuffer()),
  contentType: response.headers.get("content-type") || fallbackType,
});

const requireKey = (key: string | undefined, label: string): string => {
  if (!key) throw new TtsUpstreamError(`${label} API key is not set in the server environment`);
  return key;
};

const openAiResponse = async (request: TtsSynthesisRequest, baseUrl: string, label: string, format: "mp3" | "pcm"): Promise<Response> => {
  const { settings, key } = request;
  const response = await request.fetchFn(`${baseUrl.replace(/\/+$/, "")}/audio/speech`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({
      model: settings.model || ttsProviderInfo(settings.provider).defaultModel || "tts-1",
      input: request.text,
      voice: settings.voice || "alloy",
      response_format: format,
    }),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return upstream(response, label);
};

const openAiSpeech = async (request: TtsSynthesisRequest, baseUrl: string, label: string): Promise<TtsClip> =>
  clip(await openAiResponse(request, baseUrl, label, "mp3"), "audio/mpeg");

const elevenLabsResponse = async (request: TtsSynthesisRequest, stream: boolean): Promise<Response> => {
  const key = requireKey(request.key, "ElevenLabs");
  const voice = request.settings.voice || ttsProviderInfo("elevenlabs").defaultVoice;
  const response = await request.fetchFn(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}${stream ? "/stream?output_format=pcm_24000" : "?output_format=mp3_44100_128"}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "xi-api-key": key, ...(stream ? {} : { accept: "audio/mpeg" }) },
      body: JSON.stringify({
        text: request.text,
        model_id: request.settings.model || ttsProviderInfo("elevenlabs").defaultModel,
      }),
      ...(request.signal ? { signal: request.signal } : {}),
    },
  );
  return upstream(response, "ElevenLabs");
};

const elevenLabs = async (request: TtsSynthesisRequest): Promise<TtsClip> =>
  clip(await elevenLabsResponse(request, false), "audio/mpeg");

/** Google voice names start with their language ("en-US-Neural2-F"). */
export const googleLanguageCode = (voice: string, lang?: string): string => {
  const fromVoice = /^([a-z]{2,3}-[A-Z]{2}|cmn-[A-Z]{2}|yue-[A-Z]{2})-/.exec(voice)?.[1];
  if (fromVoice) return fromVoice;
  const tag = (lang ?? "").replace(/_/g, "-");
  return /^[a-z]{2,3}(-[A-Za-z]{2})?$/.test(tag) && tag !== "auto" ? tag : "en-US";
};

const google = async (request: TtsSynthesisRequest): Promise<TtsClip> => {
  const key = requireKey(request.key, "Google Cloud Text-to-Speech");
  const voice = request.settings.voice;
  const response = await request.fetchFn("https://texttospeech.googleapis.com/v1/text:synthesize", {
    method: "POST",
    // The header keeps the key out of URLs and access logs.
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      input: { text: request.text },
      voice: {
        languageCode: googleLanguageCode(voice, request.lang),
        ...(voice ? { name: voice } : {}),
      },
      audioConfig: { audioEncoding: "MP3" },
    }),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  const payload = await (await upstream(response, "Google Cloud Text-to-Speech")).json() as { audioContent?: unknown };
  if (typeof payload.audioContent !== "string" || !payload.audioContent) {
    throw new TtsUpstreamError("Google Cloud Text-to-Speech returned no audio");
  }
  return { audio: Buffer.from(payload.audioContent, "base64"), contentType: "audio/mpeg" };
};

const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string): Buffer => createHmac("sha256", key).update(value).digest();

export interface SigV4Input {
  method: string;
  host: string;
  path: string;
  /** Already-canonical query string (sorted, encoded); empty for none. */
  query?: string;
  headers: Record<string, string>;
  body: string;
  service: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  date: Date;
}

/** AWS Signature Version 4 headers (`x-amz-date`, `authorization`) for one request. */
export function signAwsV4(input: SigV4Input): Record<string, string> {
  const amzDate = input.date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...input.headers, host: input.host, "x-amz-date": amzDate };
  const names = Object.keys(headers).map((name) => name.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  const canonicalHeaders = names.map((name) => `${name}:${String(lower[name]).trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    input.method, input.path, input.query ?? "", canonicalHeaders, signedHeaders, sha256(input.body),
  ].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), input.service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return {
    "x-amz-date": amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** Polly's PCM tops out at 16 kHz. */
const POLLY_PCM_RATE = 16_000;

const pollyResponse = async (request: TtsSynthesisRequest, stream: boolean): Promise<Response> => {
  const accessKeyId = requireKey(request.key, "Amazon Polly access key");
  const secretAccessKey = requireKey(request.secret, "Amazon Polly secret");
  const info = ttsProviderInfo("polly");
  const region = request.settings.region || info.defaultRegion;
  const host = `polly.${region}.amazonaws.com`;
  const body = JSON.stringify({
    Engine: request.settings.model || info.defaultModel,
    OutputFormat: stream ? "pcm" : "mp3",
    ...(stream ? { SampleRate: String(POLLY_PCM_RATE) } : {}),
    Text: request.text,
    VoiceId: request.settings.voice || info.defaultVoice,
  });
  const headers = { "content-type": "application/json" };
  const signed = signAwsV4({
    method: "POST", host, path: "/v1/speech", headers, body, service: "polly", region,
    accessKeyId, secretAccessKey, date: (request.now ?? (() => new Date()))(),
  });
  const response = await request.fetchFn(`https://${host}/v1/speech`, {
    method: "POST",
    headers: { ...headers, ...signed },
    body,
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return upstream(response, "Amazon Polly");
};

const polly = async (request: TtsSynthesisRequest): Promise<TtsClip> =>
  clip(await pollyResponse(request, false), "audio/mpeg");

const gradium = async (request: TtsSynthesisRequest): Promise<TtsClip> => {
  const key = requireKey(request.key, "Gradium");
  const response = await request.fetchFn("https://api.gradium.ai/api/post/speech/tts", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify({
      text: request.text,
      voice_id: request.settings.voice || ttsProviderInfo("gradium").defaultVoice,
      output_format: "wav",
      only_audio: true,
      ...(request.settings.model ? { model_name: request.settings.model } : {}),
    }),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return clip(await upstream(response, "Gradium"), "audio/wav");
};

const XML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;" };

/** Text as XML character data or an attribute value; characters XML 1.0 does
 *  not allow (control characters, lone surrogates) are dropped. */
export const escapeSsml = (text: string): string => text
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, "")
  .replace(/[&<>"']/g, (char) => XML_ENTITIES[char]!);

/** Configured voice, otherwise a Ukrainian one for Ukrainian text and the
 *  multilingual default for the rest. */
const azureVoice = (voice: string, lang?: string): string =>
  voice || (/^uk(?:[-_]|$)/i.test(lang ?? "") ? "uk-UA-PolinaNeural" : ttsProviderInfo("azure").defaultVoice);

// REST text-to-speech: SSML in, the chosen `X-Microsoft-OutputFormat` out.
//   https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech
//   https://learn.microsoft.com/en-us/azure/ai-services/speech-service/speech-synthesis-markup-structure
const azureResponse = async (request: TtsSynthesisRequest, stream: boolean): Promise<Response> => {
  const key = requireKey(request.key, "Azure Speech");
  const { region } = request.settings;
  // The region becomes the host that receives the key: list members only.
  if (!isAzureSpeechRegion(region)) throw new TtsUpstreamError("Azure Speech region is missing or not a known region");
  const voice = azureVoice(request.settings.voice, request.lang);
  // A voice speaks the language its name starts with; `xml:lang` matches it.
  const language = googleLanguageCode(voice, request.lang);
  const response = await request.fetchFn(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: "POST",
    headers: {
      "ocp-apim-subscription-key": key,
      "content-type": "application/ssml+xml",
      "x-microsoft-outputformat": stream ? "raw-24khz-16bit-mono-pcm" : "audio-24khz-48kbitrate-mono-mp3",
      // Required: the application's name.
      "user-agent": "Polyth",
    },
    body: `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeSsml(language)}">`
      + `<voice name="${escapeSsml(voice)}">${escapeSsml(request.text)}</voice></speak>`,
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return upstream(response, "Azure Speech");
};

const azure = async (request: TtsSynthesisRequest): Promise<TtsClip> =>
  clip(await azureResponse(request, false), "audio/mpeg");

/** Sonic 3.6 base languages and regional locales:
 *  https://docs.cartesia.ai/build-with-cartesia/tts-models/latest
 *  https://docs.cartesia.ai/build-with-cartesia/capability-guides/advanced-capabilities */
const CARTESIA_LANGUAGES = new Set((
  "en fr de es pt zh ja hi ko it nl pl ru sv tr tl bg ro ar cs el fi hr ms sk da ta uk hu no vi bn th he ka id te gu kn "
  + "ml mr pa or ur"
).split(" "));
const CARTESIA_LOCALES = new Map((
  "en-GB en-US en-IN en-IE en-ZA en-NZ en-SG en-AU en-CA es-ES es-MX es-US fr-FR fr-CA nl-NL nl-BE pt-PT pt-BR bg-BG "
  + "bn-IN cs-CZ da-DK de-DE el-GR fi-FI gu-IN he-IL hi-IN hr-HR hu-HU id-ID it-IT ja-JP ka-GE kn-IN ko-KR ml-IN mr-IN "
  + "ms-MY no-NO or-IN pa-IN pl-PL ro-RO ru-RU sk-SK sv-SE ta-IN te-IN th-TH tl-PH tr-TR uk-UA ur-IN vi-VN zh-CN"
).split(" ").map((locale) => [locale.toLowerCase(), locale]));

/** The `locale` Cartesia takes for a package language tag; undefined leaves the
 *  language to the model (`auto`, or one it does not list). */
export const cartesiaLocale = (lang?: string): string | undefined => {
  const tag = (lang ?? "").trim().toLowerCase().replace(/_/g, "-");
  const base = tag.split("-", 1)[0]!;
  return CARTESIA_LOCALES.get(tag) ?? (CARTESIA_LANGUAGES.has(base) ? base : undefined);
};

// `POST /tts/bytes` streams the audio of a whole transcript:
//   https://docs.cartesia.ai/api-reference/tts/bytes
//   https://docs.cartesia.ai/use-the-api/api-conventions
// No request field keeps content out of training; the opt-out is a form on the
// account, and zero data retention is an Enterprise setting.
const cartesiaResponse = async (request: TtsSynthesisRequest, stream: boolean): Promise<Response> => {
  const key = requireKey(request.key, "Cartesia");
  const info = ttsProviderInfo("cartesia");
  const locale = cartesiaLocale(request.lang);
  const response = await request.fetchFn("https://api.cartesia.ai/tts/bytes", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "cartesia-version": "2026-08-14",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model_id: request.settings.model || info.defaultModel,
      transcript: request.text,
      voice: request.settings.voice || info.defaultVoice,
      ...(locale ? { locale } : {}),
      output_format: stream
        ? { container: "raw", encoding: "pcm_s16le", sample_rate: 24_000 }
        : { container: "mp3", sample_rate: 44_100, bit_rate: 128_000 },
    }),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return upstream(response, "Cartesia");
};

const cartesia = async (request: TtsSynthesisRequest): Promise<TtsClip> =>
  clip(await cartesiaResponse(request, false), "audio/mpeg");

/** Synthesize one clip with the configured service. */
export async function synthesizeSpeech(request: TtsSynthesisRequest): Promise<TtsClip> {
  const text = request.text.slice(0, ttsProviderInfo(request.settings.provider).maxChars);
  const bounded = { ...request, text };
  switch (request.settings.provider) {
    case "openai": return openAiSpeech({ ...bounded, key: requireKey(request.key, "OpenAI TTS") }, "https://api.openai.com/v1", "OpenAI TTS");
    case "elevenlabs": return elevenLabs(bounded);
    case "google": return google(bounded);
    case "polly": return polly(bounded);
    case "gradium": return gradium(bounded);
    case "azure": return azure(bounded);
    case "cartesia": return cartesia(bounded);
    case "openai-compatible": return openAiSpeech(bounded, request.settings.baseUrl, "TTS server");
  }
}

/** Start synthesis and hand back the audio as it is generated. Resolves once
 *  the service has accepted the request (a refusal throws before any audio);
 *  only for `streamsPcm` services. */
export async function synthesizeSpeechStream(request: TtsSynthesisRequest): Promise<TtsPcmStream> {
  const text = request.text.slice(0, ttsProviderInfo(request.settings.provider).maxChars);
  const bounded = { ...request, text };
  let response: Response;
  let sampleRate = 24_000;
  switch (request.settings.provider) {
    case "openai":
      response = await openAiResponse({ ...bounded, key: requireKey(request.key, "OpenAI TTS") }, "https://api.openai.com/v1", "OpenAI TTS", "pcm");
      break;
    case "elevenlabs":
      response = await elevenLabsResponse(bounded, true);
      break;
    case "polly":
      response = await pollyResponse(bounded, true);
      sampleRate = POLLY_PCM_RATE;
      break;
    case "azure":
      response = await azureResponse(bounded, true);
      break;
    case "cartesia":
      response = await cartesiaResponse(bounded, true);
      break;
    default:
      throw new TtsUpstreamError(`${ttsProviderInfo(request.settings.provider).label} does not stream audio`);
  }
  if (!response.body) throw new TtsUpstreamError(`${ttsProviderInfo(request.settings.provider).label} returned no audio`);
  return { body: response.body, sampleRate };
}
