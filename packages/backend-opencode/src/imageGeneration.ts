// Direct provider transport for image generation and editing. Like
// smallModel.ts it lives in the OpenCode backend: feature packages never see a
// provider credential or make a provider HTTP call.
//
// Every request is billed, so nothing here retries, ever. Responses are
// bounded and every image is identified from its own bytes, because a provider
// (or whatever sits in front of it) may claim a type it does not return.
// Errors carry only the status and the provider's short error text: never the
// key, the prompt, a header or the raw body.
import type {
  ImageGenerationAspect, ImageGenerationImage, ImageGenerationRequest, ImageGenerationResult, ModelRef,
} from "@polyth/contracts";
import { readAuth, stringValue, timeoutSignal } from "./smallModel.ts";

const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024;
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_IMAGES = 4;

type Provider = "openai" | "google" | "openrouter";

const provider = (model: ModelRef): Provider | undefined => {
  const id = model.providerID.toLowerCase();
  return id === "openai" || id === "google" || id === "openrouter" ? id : undefined;
};

/** The stored API key for a provider, or undefined. An OpenAI OAuth login is a
 * ChatGPT session, not an Images API credential, so it never counts. */
const credential = (id: Provider): string | undefined => {
  const entry = readAuth()[id];
  const stored = entry && entry.type !== "oauth" ? stringValue(entry.key) : undefined;
  if (id === "openai") return process.env.OPENAI_API_KEY || stored;
  if (id === "google") return process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY || stored;
  return process.env.OPENROUTER_API_KEY || stored;
};

export function canGenerateImageDirect(model: ModelRef): boolean {
  const id = provider(model);
  return id !== undefined && credential(id) !== undefined;
}

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const unsupportedFormat = (): Error => fail("unavailable", "provider returned an unsupported image format");

const unsupported = (providerID: string): Error =>
  fail("unsupported", `direct image transport is unavailable for provider ${providerID}`);

const ASPECT_RATIO: Record<ImageGenerationAspect, string> = { square: "1:1", landscape: "16:9", portrait: "9:16" };
const OPENAI_SIZE: Record<ImageGenerationAspect, string> = {
  square: "1024x1024", landscape: "1536x1024", portrait: "1024x1536",
};

/** Read the body without trusting content-length or buffering without a cap. */
const readBounded = async (response: Response): Promise<Uint8Array | undefined> => {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
};

const parseJson = (bytes: Uint8Array | undefined): unknown => {
  if (!bytes) return undefined;
  try { return JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { return undefined; }
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const POLICY_TEXT = /safety|policy|moderation|blocked|not allowed/i;

/** A provider's own error text is useful to the agent ("unknown size") but is
 * not trusted: an auth failure can quote part of the key back, so that status
 * carries no provider text at all, and the key is cut out of anything else. */
const httpFailure = async (response: Response, secret: string): Promise<Error> => {
  const status = response.status;
  const body = parseJson(await readBounded(response).catch(() => undefined));
  const raw = stringValue(record(record(body).error).message);
  const code = status === 401 || status === 403 ? "auth-rejected"
    : status === 404 ? "invalid-model"
    : (status === 400 || status === 422) && raw && POLICY_TEXT.test(raw) ? "refused"
    : "unavailable";
  const text = code === "auth-rejected" ? undefined : raw?.split(secret).join("[redacted]").slice(0, 200);
  return fail(code, `image generation failed (${status})${text ? `: ${text}` : ""}`);
};

const sniffMime = (b: Uint8Array): string | undefined => {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && Buffer.from(b.subarray(0, 4)).toString("latin1") === "RIFF"
    && Buffer.from(b.subarray(8, 12)).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
};

/** Decode one provider image. The claimed type is ignored on purpose. */
const decodeImage = (b64: unknown): ImageGenerationImage => {
  if (typeof b64 !== "string") throw unsupportedFormat();
  const clean = b64.replace(/\s+/g, "");
  if (!clean || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) throw unsupportedFormat();
  if (Math.floor(clean.length * 3 / 4) > MAX_IMAGE_BYTES) throw unsupportedFormat();
  const data = new Uint8Array(Buffer.from(clean, "base64"));
  const mime = sniffMime(data);
  if (!mime || data.byteLength > MAX_IMAGE_BYTES) throw unsupportedFormat();
  return { mime, data };
};

const toBase64 = (data: Uint8Array): string => Buffer.from(data).toString("base64");
const extension = (mime: string): string => mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";

const noImage = (refusal: boolean): Error => refusal
  ? fail("refused", "provider declined to generate an image")
  : fail("unavailable", "provider returned no image");

/** `data[].b64_json` shared by OpenAI and OpenRouter. A link is never fetched:
 * that would be an unbounded request to an arbitrary host. */
const dataImages = (body: unknown): ImageGenerationImage[] => {
  const items = record(body).data;
  const list = Array.isArray(items) ? items.slice(0, MAX_IMAGES) : [];
  const images: ImageGenerationImage[] = [];
  for (const item of list) {
    const entry = record(item);
    if (entry.b64_json === undefined && typeof entry.url === "string") {
      throw fail("unavailable", "provider returned a link instead of image data");
    }
    images.push(decodeImage(entry.b64_json));
  }
  return images;
};

const REFUSAL_FINISH = /SAFETY|PROHIBITED|BLOCK|RECITATION/;

const googleResult = (body: unknown): { images: ImageGenerationImage[]; text?: string; refusal: boolean } => {
  const root = record(body);
  const candidate = record(Array.isArray(root.candidates) ? root.candidates[0] : undefined);
  const parts = record(candidate.content).parts;
  const images: ImageGenerationImage[] = [];
  const texts: string[] = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    const p = record(part);
    const inline = record(p.inlineData ?? p.inline_data);
    if (inline.data !== undefined) {
      if (images.length < MAX_IMAGES) images.push(decodeImage(inline.data));
    } else if (typeof p.text === "string" && p.text) texts.push(p.text);
  }
  const finish = typeof candidate.finishReason === "string" ? candidate.finishReason : "";
  const refusal = Boolean(stringValue(record(root.promptFeedback).blockReason)) || REFUSAL_FINISH.test(finish);
  return { images, ...(texts.length ? { text: texts.join("\n") } : {}), refusal };
};

/** Make one billed request: never retried, bounded response, parsed JSON.
 * A redirect is refused: these endpoints do not redirect, and following one
 * would carry the key header to another host. */
const send = async (url: string, secret: string, init: RequestInit): Promise<unknown> => {
  const response = await fetch(url, { method: "POST", redirect: "error", ...init });
  if (!response.ok) throw await httpFailure(response, secret);
  const bytes = await readBounded(response);
  if (!bytes) throw fail("unavailable", "provider response was too large");
  const body = parseJson(bytes);
  if (body === undefined) throw fail("unavailable", "provider returned an unreadable response");
  return body;
};

export async function generateImageDirect(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
  const { model } = request;
  const id = provider(model);
  const key = id ? credential(id) : undefined;
  if (!id || !key) throw unsupported(model.providerID);
  const started = performance.now();
  const signal = timeoutSignal(request.signal, request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const inputs = request.images ?? [];
  const aspect = request.aspect;
  let images: ImageGenerationImage[] = [];
  let text: string | undefined;
  let refusal = false;

  if (id === "openai") {
    const base = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
    const authorization = `Bearer ${key}`;
    const size = aspect ? OPENAI_SIZE[aspect] : undefined;
    if (inputs.length) {
      const form = new FormData();
      form.append("model", model.modelID);
      form.append("prompt", request.prompt);
      inputs.forEach((image, index) => form.append(
        "image[]", new Blob([image.data as BlobPart], { type: image.mime }), `image-${index + 1}.${extension(image.mime)}`,
      ));
      if (size) form.append("size", size);
      images = dataImages(await send(`${base}/images/edits`, key, { headers: { authorization }, body: form, signal }));
    } else {
      images = dataImages(await send(`${base}/images/generations`, key, {
        headers: { authorization, "content-type": "application/json" }, signal,
        body: JSON.stringify({ model: model.modelID, prompt: request.prompt, n: 1, ...(size ? { size } : {}) }),
      }));
    }
  } else if (id === "google") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.modelID)}:generateContent`;
    const parsed = googleResult(await send(url, key, {
      headers: { "x-goog-api-key": key, "content-type": "application/json" }, signal,
      body: JSON.stringify({
        contents: [{ parts: [
          ...inputs.map((image) => ({ inline_data: { mime_type: image.mime, data: toBase64(image.data) } })),
          { text: request.prompt },
        ] }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          ...(aspect ? { imageConfig: { aspectRatio: ASPECT_RATIO[aspect] } } : {}),
        },
      }),
    }));
    ({ images, text, refusal } = parsed);
  } else {
    const base = (process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
    images = dataImages(await send(`${base}/images`, key, {
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, signal,
      body: JSON.stringify({
        model: model.modelID, prompt: request.prompt, response_format: "b64_json",
        ...(aspect ? { aspect_ratio: ASPECT_RATIO[aspect] } : {}),
        ...(inputs.length ? {
          input_references: inputs.map((image) => ({
            type: "image_url", image_url: { url: `data:${image.mime};base64,${toBase64(image.data)}` },
          })),
        } : {}),
      }),
    }));
  }

  if (!images.length) throw noImage(refusal);
  return {
    images, ...(text ? { text } : {}), providerID: model.providerID, modelID: model.modelID,
    latencyMs: Math.round(performance.now() - started),
  };
}
