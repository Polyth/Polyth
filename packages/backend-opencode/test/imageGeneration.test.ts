import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canGenerateImageDirect, generateImageDirect } from "../src/imageGeneration.ts";

const ENV = [
  "XDG_DATA_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY",
  "OPENROUTER_API_KEY", "OPENROUTER_BASE_URL",
];
const KEY = "sk-secret-key-123";
const PROMPT = "a very private prompt about foxes";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64");

let saved: Record<string, string | undefined> = {};
let realFetch = globalThis.fetch;
let calls: Request[] = [];
let dataDir = "";
const call = (index: number): Request => calls[index]!;

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  for (const name of ENV) delete process.env[name];
  dataDir = mkdtempSync(join(tmpdir(), "polyth-image-gen-"));
  process.env.XDG_DATA_HOME = dataDir;
  realFetch = globalThis.fetch;
  calls = [];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

const stub = (respond: (request: Request) => Response | Promise<Response>) => {
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    return respond(request);
  };
};
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const writeAuth = (auth: unknown) => {
  mkdirSync(join(dataDir, "opencode"), { recursive: true });
  writeFileSync(join(dataDir, "opencode", "auth.json"), JSON.stringify(auth));
};
const openai = { providerID: "openai", modelID: "gpt-image-1" };
const google = { providerID: "google", modelID: "gemini 2.5/image" };
const openrouter = { providerID: "openrouter", modelID: "vendor/img" };
const input = [{ mime: "image/png", data: new Uint8Array(PNG) }];

test("canGenerateImageDirect matrix", () => {
  assert.equal(canGenerateImageDirect(openai), false);
  process.env.OPENAI_API_KEY = KEY;
  assert.equal(canGenerateImageDirect(openai), true);
  assert.equal(canGenerateImageDirect({ providerID: "OpenAI", modelID: "x" }), true);
  assert.equal(canGenerateImageDirect({ providerID: "anthropic", modelID: "x" }), false);
  delete process.env.OPENAI_API_KEY;
  writeAuth({ openai: { type: "oauth", access: "a", refresh: "r" }, google: { type: "api", key: KEY }, openrouter: { key: KEY } });
  assert.equal(canGenerateImageDirect(openai), false);
  assert.equal(canGenerateImageDirect(google), true);
  assert.equal(canGenerateImageDirect(openrouter), true);
  writeAuth({ openai: { type: "api", key: KEY } });
  assert.equal(canGenerateImageDirect(openai), true);
  assert.equal(canGenerateImageDirect(google), false);
  process.env.GEMINI_API_KEY = KEY;
  assert.equal(canGenerateImageDirect(google), true);
});

test("no credential is unsupported and never calls fetch", async () => {
  stub(() => json({}));
  for (const model of [openai, google, openrouter, { providerID: "groq", modelID: "x" }]) {
    await assert.rejects(generateImageDirect({ model, prompt: PROMPT }), { code: "unsupported" });
  }
  writeAuth({ openai: { type: "oauth", access: "a" } });
  await assert.rejects(generateImageDirect({ model: openai, prompt: PROMPT }), { code: "unsupported" });
  assert.equal(calls.length, 0);
});

test("openai text to image: URL, headers, body, size mapping", async () => {
  process.env.OPENAI_API_KEY = KEY;
  stub(() => json({ data: [{ b64_json: b64(PNG) }] }));
  const result = await generateImageDirect({ model: openai, prompt: PROMPT, aspect: "landscape" });
  assert.equal(calls.length, 1);
  assert.equal(call(0).url, "https://api.openai.com/v1/images/generations");
  assert.equal(call(0).method, "POST");
  assert.equal(call(0).headers.get("authorization"), `Bearer ${KEY}`);
  assert.deepEqual(await call(0).json(), { model: "gpt-image-1", prompt: PROMPT, n: 1, size: "1536x1024" });
  assert.deepEqual(result.images, [{ mime: "image/png", data: new Uint8Array(PNG) }]);
  assert.equal(result.providerID, "openai");
  assert.equal(result.modelID, "gpt-image-1");
  assert.equal(typeof result.latencyMs, "number");
  for (const [aspect, size] of [["square", "1024x1024"], ["portrait", "1024x1536"]] as const) {
    await generateImageDirect({ model: openai, prompt: "p", aspect });
    assert.equal((await calls.at(-1)!.json() as { size: string }).size, size);
  }
  await generateImageDirect({ model: openai, prompt: "p" });
  assert.equal("size" in await calls.at(-1)!.json(), false);
});

test("openai honours OPENAI_BASE_URL and reads an api key from auth.json", async () => {
  writeAuth({ openai: { type: "api", key: KEY } });
  process.env.OPENAI_BASE_URL = "https://proxy.test/v1/";
  stub(() => json({ data: [{ b64_json: b64(PNG) }] }));
  await generateImageDirect({ model: openai, prompt: "p" });
  assert.equal(call(0).url, "https://proxy.test/v1/images/generations");
  assert.equal(call(0).headers.get("authorization"), `Bearer ${KEY}`);
});

test("openai edit: multipart image[] fields", async () => {
  process.env.OPENAI_API_KEY = KEY;
  stub(() => json({ data: [{ b64_json: b64(JPEG) }] }));
  const images = [{ mime: "image/png", data: new Uint8Array(PNG) }, { mime: "image/jpeg", data: new Uint8Array(JPEG) }];
  const result = await generateImageDirect({ model: openai, prompt: PROMPT, images, aspect: "portrait" });
  assert.equal(call(0).url, "https://api.openai.com/v1/images/edits");
  assert.match(call(0).headers.get("content-type") ?? "", /^multipart\/form-data/);
  assert.equal(call(0).headers.get("authorization"), `Bearer ${KEY}`);
  const form = await call(0).formData();
  assert.equal(form.get("model"), "gpt-image-1");
  assert.equal(form.get("prompt"), PROMPT);
  assert.equal(form.get("size"), "1024x1536");
  const files = form.getAll("image[]") as File[];
  assert.deepEqual(files.map((f) => [f.name, f.type]), [["image-1.png", "image/png"], ["image-2.jpg", "image/jpeg"]]);
  assert.deepEqual(new Uint8Array(await files[0]!.arrayBuffer()), new Uint8Array(PNG));
  assert.equal(result.images[0]!.mime, "image/jpeg");
});

test("openai edit omits size without aspect", async () => {
  process.env.OPENAI_API_KEY = KEY;
  stub(() => json({ data: [{ b64_json: b64(PNG) }] }));
  await generateImageDirect({ model: openai, prompt: "p", images: input });
  assert.equal((await call(0).formData()).has("size"), false);
});

test("google text to image: URL, key header, body, parts", async () => {
  process.env.GEMINI_API_KEY = KEY;
  stub(() => json({ candidates: [{ content: { parts: [
    { text: "Here" }, { inlineData: { mimeType: "image/png", data: b64(PNG) } }, { text: "done" },
  ] } }] }));
  const result = await generateImageDirect({ model: google, prompt: PROMPT, aspect: "square" });
  assert.equal(call(0).url, "https://generativelanguage.googleapis.com/v1beta/models/gemini%202.5%2Fimage:generateContent");
  assert.equal(call(0).method, "POST");
  assert.equal(call(0).headers.get("x-goog-api-key"), KEY);
  assert.equal(call(0).url.includes(KEY), false);
  assert.deepEqual(await call(0).json(), {
    contents: [{ parts: [{ text: PROMPT }] }],
    generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "1:1" } },
  });
  assert.equal(result.text, "Here\ndone");
  assert.equal(result.images.length, 1);
});

test("google prefers GOOGLE_GENERATIVE_AI_API_KEY, edits with inline_data, accepts snake_case reply, omits imageConfig", async () => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = KEY;
  process.env.GEMINI_API_KEY = "other";
  stub(() => json({ candidates: [{ content: { parts: [{ inline_data: { mime_type: "image/webp", data: b64(WEBP) } }] } }] }));
  const result = await generateImageDirect({ model: google, prompt: PROMPT, images: input });
  assert.equal(call(0).headers.get("x-goog-api-key"), KEY);
  assert.deepEqual(await call(0).json(), {
    contents: [{ parts: [{ inline_data: { mime_type: "image/png", data: b64(PNG) } }, { text: PROMPT }] }],
    generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
  });
  assert.equal(result.images[0]!.mime, "image/webp");
  assert.equal(result.text, undefined);
  for (const [aspect, ratio] of [["landscape", "16:9"], ["portrait", "9:16"]] as const) {
    await generateImageDirect({ model: google, prompt: "p", aspect });
    const body = await calls.at(-1)!.json() as { generationConfig: { imageConfig: { aspectRatio: string } } };
    assert.equal(body.generationConfig.imageConfig.aspectRatio, ratio);
  }
});

test("google refusal signals map to refused; plain empty is unavailable", async () => {
  process.env.GEMINI_API_KEY = KEY;
  stub(() => json({ promptFeedback: { blockReason: "SAFETY" } }));
  await assert.rejects(generateImageDirect({ model: google, prompt: PROMPT }), { code: "refused" });
  for (const finishReason of ["IMAGE_SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "RECITATION"]) {
    stub(() => json({ candidates: [{ finishReason, content: { parts: [{ text: "no" }] } }] }));
    await assert.rejects(generateImageDirect({ model: google, prompt: PROMPT }), { code: "refused" });
  }
  stub(() => json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "no" }] } }] }));
  await assert.rejects(generateImageDirect({ model: google, prompt: PROMPT }), { code: "unavailable", message: "provider returned no image" });
});

test("openrouter: URL, body, aspect, input_references", async () => {
  process.env.OPENROUTER_API_KEY = KEY;
  stub(() => json({ data: [{ b64_json: b64(WEBP) }] }));
  await generateImageDirect({ model: openrouter, prompt: PROMPT });
  assert.equal(call(0).url, "https://openrouter.ai/api/v1/images");
  assert.equal(call(0).headers.get("authorization"), `Bearer ${KEY}`);
  assert.deepEqual(await call(0).json(), { model: "vendor/img", prompt: PROMPT, response_format: "b64_json" });
  const result = await generateImageDirect({ model: openrouter, prompt: PROMPT, aspect: "landscape", images: input });
  assert.deepEqual(await call(1).json(), {
    model: "vendor/img", prompt: PROMPT, response_format: "b64_json", aspect_ratio: "16:9",
    input_references: [{ type: "image_url", image_url: { url: `data:image/png;base64,${b64(PNG)}` } }],
  });
  assert.equal(result.images[0]!.mime, "image/webp");
  process.env.OPENROUTER_BASE_URL = "https://or.test/api";
  await generateImageDirect({ model: openrouter, prompt: "p", aspect: "portrait" });
  assert.equal(call(2).url, "https://or.test/api/images");
  assert.equal((await call(2).json() as { aspect_ratio: string }).aspect_ratio, "9:16");
});

test("openrouter: a url-only item fails and is never fetched", async () => {
  process.env.OPENROUTER_API_KEY = KEY;
  stub(() => json({ data: [{ url: "https://cdn.test/x.png" }] }));
  await assert.rejects(generateImageDirect({ model: openrouter, prompt: PROMPT }),
    { code: "unavailable", message: "provider returned a link instead of image data" });
  assert.equal(calls.length, 1);
});

test("mime comes from the bytes when the provider lies", async () => {
  process.env.OPENAI_API_KEY = KEY;
  stub(() => json({ data: [{ b64_json: b64(JPEG), mime_type: "image/png" }, { b64_json: b64(WEBP) }] }));
  const result = await generateImageDirect({ model: openai, prompt: "p" });
  assert.deepEqual(result.images.map((i) => i.mime), ["image/jpeg", "image/webp"]);
});

test("unsupported formats, bad base64 and oversize images are rejected", async () => {
  process.env.OPENAI_API_KEY = KEY;
  const bad: unknown[] = [
    b64("<svg xmlns='http://www.w3.org/2000/svg'/>"), b64("GIF89a....."), "", "!!!not base64!!!", "AAAAA", 42,
    b64(Buffer.concat([PNG, Buffer.alloc(24 * 1024 * 1024)])),
  ];
  for (const value of bad) {
    stub(() => json({ data: [{ b64_json: value }] }));
    await assert.rejects(generateImageDirect({ model: openai, prompt: "p" }),
      { code: "unavailable", message: "provider returned an unsupported image format" });
  }
});

test("at most four images are returned", async () => {
  process.env.OPENAI_API_KEY = KEY;
  stub(() => json({ data: Array.from({ length: 6 }, () => ({ b64_json: b64(PNG) })) }));
  assert.equal((await generateImageDirect({ model: openai, prompt: "p" })).images.length, 4);
});

test("an empty data array is unavailable", async () => {
  process.env.OPENAI_API_KEY = KEY;
  stub(() => json({ data: [] }));
  await assert.rejects(generateImageDirect({ model: openai, prompt: "p" }), { code: "unavailable", message: "provider returned no image" });
});

test("oversized responses are refused by content-length and while streaming", async () => {
  process.env.OPENAI_API_KEY = KEY;
  stub(() => json({ data: [] }, 200, { "content-length": String(49 * 1024 * 1024) }));
  await assert.rejects(generateImageDirect({ model: openai, prompt: "p" }), { code: "unavailable" });
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  stub(() => new Response(new ReadableStream({
    pull(controller) { sent += 1; if (sent > 80) controller.close(); else controller.enqueue(chunk); },
  }), { status: 200 }));
  await assert.rejects(generateImageDirect({ model: openai, prompt: "p" }), { code: "unavailable" });
  assert.ok(sent < 60, `stopped reading early (read ${sent} MiB)`);
});

test("HTTP status mapping and safe messages", async () => {
  process.env.OPENAI_API_KEY = KEY;
  const cases: Array<[number, unknown, string]> = [
    [401, { error: { message: "bad key" } }, "auth-rejected"],
    [403, {}, "auth-rejected"],
    [404, { error: { message: "no such model" } }, "invalid-model"],
    [400, { error: { message: "Your request was rejected by the safety system" } }, "refused"],
    [422, { error: { message: "content policy violation" } }, "refused"],
    [400, { error: { message: "size is invalid" } }, "unavailable"],
    [500, { error: { message: "boom" } }, "unavailable"],
    [429, "not json", "unavailable"],
  ];
  for (const [status, body, code] of cases) {
    stub(() => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
    await assert.rejects(generateImageDirect({ model: openai, prompt: PROMPT }), (error: Error & { code?: string }) => {
      assert.equal(error.code, code);
      assert.match(error.message, new RegExp(`^image generation failed \\(${status}\\)`));
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes(PROMPT), false);
      return true;
    });
  }
  stub(() => json({ error: { message: "x".repeat(500) } }, 500));
  await assert.rejects(generateImageDirect({ model: openai, prompt: "p" }),
    (error: Error) => error.message === `image generation failed (500): ${"x".repeat(200)}`);
});

test("an auth failure quotes nothing from the provider, and the key is cut from any other error", async () => {
  process.env.OPENAI_API_KEY = KEY;
  // A provider's 401 text can carry part of the key ("Incorrect API key provided: sk-…abcd").
  stub(() => json({ error: { message: `Incorrect API key provided: ${KEY.slice(0, 4)}…${KEY.slice(-4)}` } }, 401));
  await assert.rejects(generateImageDirect({ model: openai, prompt: "p" }),
    (error: Error) => error.message === "image generation failed (401)");
  stub(() => json({ error: { message: `upstream rejected header ${KEY} for this route` } }, 500));
  await assert.rejects(generateImageDirect({ model: openai, prompt: "p" }),
    (error: Error) => error.message === "image generation failed (500): upstream rejected header [redacted] for this route");
});

test("a redirect is refused rather than followed with the key", async () => {
  process.env.GEMINI_API_KEY = KEY;
  let redirect: unknown;
  stub((request) => { redirect = request.redirect; return json({ candidates: [] }); });
  await assert.rejects(generateImageDirect({ model: { providerID: "google", modelID: "m" }, prompt: "p" }));
  assert.equal(redirect, "error");
});

test("exactly one fetch per failing request", async () => {
  process.env.OPENROUTER_API_KEY = KEY;
  stub(() => json({ error: { message: "down" } }, 503));
  await assert.rejects(generateImageDirect({ model: openrouter, prompt: "p" }), { code: "unavailable" });
  assert.equal(calls.length, 1);
});

test("AbortSignal aborts the request", async () => {
  process.env.OPENAI_API_KEY = KEY;
  let observed = false;
  globalThis.fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => { observed = true; reject(new DOMException("aborted", "AbortError")); }, { once: true });
  });
  const controller = new AbortController();
  const pending = generateImageDirect({ model: openai, prompt: "p", signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(observed, true);
});

test("timeoutMs aborts a stalled request", async () => {
  process.env.OPENAI_API_KEY = KEY;
  globalThis.fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
  // AbortSignal.timeout's timer is unref'd; keep the loop alive so the test can observe it.
  const keepAlive = setTimeout(() => undefined, 2000);
  try {
    await assert.rejects(generateImageDirect({ model: openai, prompt: "p", timeoutMs: 20 }), { name: "TimeoutError" });
  } finally { clearTimeout(keepAlive); }
});
